import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Server } from 'node:net';
import { join, isAbsolute, normalize } from 'node:path';
import { endpoints, labEnvironment, launcher, readOnlyInputs, type IsolationDriver, type IsolationSpec } from './types.js';

const IMAGE_REF_RE = /^[a-zA-Z0-9][\w./:@-]*$/;
const DEFAULT_IMAGE = 'detent-dsh:0.3.0-rc.4';

export interface LinuxContainerConfig {
  dockerBin?: string;
  /** Operator-owned DSH installation, optionally including a Linux bin/node. */
  dshHostDir?: string;
  image?: string;
  // An operator-provisioned internal network with only the MCP and inference proxies.
  proxyNetwork?: string;
  /** Optional image prefix/digest allowlist overriding `DETENT_ALLOWED_LAB_IMAGES`. */
  allowedLabImages?: readonly string[];
  /** Internal relay socket path inside the read-only launch directory (set by the driver). */
  artifactRelayPath?: string;
}

/**
 * Validate OCI image reference syntax and enforce the optional `DETENT_ALLOWED_LAB_IMAGES`
 * prefix/digest allowlist. Empty allowlist string fails closed.
 */
export function assertAllowedLabImage(image: string, allowlist?: readonly string[] | string): string {
  const trimmed = image.trim();
  if (!IMAGE_REF_RE.test(trimmed)) throw Error('UNSAFE_CONTAINER_CONFIG');
  let entries: string[] | undefined;
  if (Array.isArray(allowlist)) {
    entries = allowlist.map(entry => entry.trim()).filter(Boolean);
  } else {
    const raw = typeof allowlist === 'string' ? allowlist : process.env.DETENT_ALLOWED_LAB_IMAGES;
    if (raw !== undefined) {
      entries = raw.split(',').map(entry => entry.trim()).filter(Boolean);
    }
  }
  if (entries === undefined) {
    if (process.env.DETENT_STORAGE_PROFILE === 'production' && trimmed !== DEFAULT_IMAGE) throw Error('LAB_IMAGE_NOT_ALLOWED');
    return trimmed;
  }
  if (entries.length === 0) throw Error('LAB_IMAGE_NOT_ALLOWED');
  const allowed = entries.some(entry => {
    if (trimmed === entry) return true;
    if (entry.startsWith('sha256:')) return trimmed.endsWith('@' + entry);
    if (entry.endsWith('/') || entry.endsWith(':') || entry.endsWith('@')) return trimmed.startsWith(entry);
    return trimmed.startsWith(entry + ':') || trimmed.startsWith(entry + '@');
  });
  if (!allowed) throw Error('LAB_IMAGE_NOT_ALLOWED');
  return trimmed;
}

export function validateArtifactProxySocket(socketPath: string): string {
  const invalid = (p: string) => !isAbsolute(p) || normalize(p) === '/' || /[,"\r\n\0]/.test(p) ||
    p.split('/').some(part => part === '..' || part === '.git');
  if (invalid(socketPath)) throw Error('UNSAFE_ARTIFACT_PROXY_SOCKET');
  const real = realpathSync(socketPath);
  if (invalid(real) || real !== socketPath) throw Error('UNSAFE_ARTIFACT_PROXY_SOCKET');
  const st = lstatSync(real);
  if (st.isSymbolicLink() || !st.isSocket()) throw Error('UNSAFE_ARTIFACT_PROXY_SOCKET');
  return real;
}

function mount(path: string, readonly: boolean, destination = path) {
  const invalid = (p: string) => !isAbsolute(p) || normalize(p) === '/' || /[,"\r\n\0]/.test(p) ||
    p.split('/').some(part => part === '..' || part === '.git');
  if (invalid(path)) throw Error('UNSAFE_MOUNT');
  const source = realpathSync(path);
  if (invalid(source) || source !== path) throw Error('UNSAFE_MOUNT');
  return ['--mount', 'type=bind,src=' + source + ',dst=' + destination + ',bind-recursive=disabled' +
    (readonly ? ',readonly' : '')];
}

function labLimit(request: number, ceiling: number, integer = true) {
  if (![request, ceiling].every(value => Number.isFinite(value) && value > 0 && (!integer || Number.isSafeInteger(value))))
    throw Error('INVALID_LAB_RESOURCES');
  return Math.min(request, ceiling);
}

function loopbackEndpoints(spec: IsolationSpec) {
  return endpoints({ ...spec, allowedEndpoints: spec.allowedEndpoints?.map(({ host, port }) =>
    ({ host: host === '[::1]' ? '::1' : host, port })) });
}

export function buildLinuxContainerArgs(spec: IsolationSpec, config: LinuxContainerConfig = {}) {
  const requested = spec.labResources ?? { cpus: 2, memoryMb: 2048, pidsLimit: 256 };
  const cpus = labLimit(requested.cpus, Number(process.env.DETENT_MAX_LAB_CPUS ?? 4), false);
  const memory = labLimit(requested.memoryMb, Number(process.env.DETENT_MAX_LAB_MEMORY_MB ?? 4096));
  const pids = labLimit(requested.pidsLimit, Number(process.env.DETENT_MAX_LAB_PIDS ?? 512));
  const rawImage = spec.labImage ?? config.image ?? DEFAULT_IMAGE;
  const image = assertAllowedLabImage(rawImage, config.allowedLabImages);
  const { proxyNetwork } = config;
  if (proxyNetwork !== undefined &&
      (!/^[\w][\w.-]*$/.test(proxyNetwork) || ['host', 'bridge', 'default'].includes(proxyNetwork)))
    throw Error('UNSAFE_CONTAINER_CONFIG');
  const dshHostDir = config.dshHostDir ?? process.env.DETENT_DSH_HOST_DIR;
  const dshMount = dshHostDir === undefined ? [] : mount(dshHostDir, true, '/opt/dsh');
  if (dshHostDir && !lstatSync(dshHostDir).isDirectory()) throw Error('UNSAFE_MOUNT');
  const writable = [spec.workspace, spec.sessionHome, spec.tmpDir, ...spec.memory ? [spec.memory.history] : []];
  if ((loopbackEndpoints(spec).length || spec.artifactProxySocket) && proxyNetwork) throw Error('LAB_REQUIRES_NETWORK_NONE');
  if (spec.artifactProxySocket) validateArtifactProxySocket(spec.artifactProxySocket);
  const artifactEnv = spec.artifactProxySocket && config.artifactRelayPath
    ? ['--env', 'DETENT_ARTIFACT_PROXY_SOCKET=' + config.artifactRelayPath]
    : [];
  // Rootless Docker maps container 0:0 to the unprivileged host launcher UID/GID with zero capabilities,
  // preserving strict 0700 host bind-mount ownership for workspace, sessionHome and cleanup.
  // Never pass host PATH so custom `labImage` toolchains retain their native PATH precedence.
  return ['run', '--rm', '-i', '--pull=never', '--read-only', '--user', '0:0', '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true', '--pids-limit=' + pids,
    '--memory=' + (memory === 2048 ? '2g' : memory + 'm'), '--cpus=' + cpus,
    '--memory-swap=' + memory + 'm', '--ipc=none',
    '--network=' + (proxyNetwork ?? 'none'), '--workdir', spec.workspace,
    ...dshMount, ...writable.flatMap(path => mount(path, false)),
    ...[...new Set(readOnlyInputs(spec))].flatMap(path => mount(path, true)),
    ...labEnvironment.flatMap(key => ['--env', key]), ...artifactEnv,
    '--entrypoint', dshHostDir ? '/opt/dsh/node_modules/.bin/dsh' : 'dsh', image];
}

export function linuxContainerEntry(forwards: readonly { path: string; port: number; host?: string }[],
  { artifactRelayPath, dshHostDir }: LinuxContainerConfig, zone2 = false) {
  return [
    "import { createServer, connect } from 'node:net';",
    "import { spawn } from 'node:child_process';",
    'const forward = (path, port, host) => new Promise((resolve, reject) => {',
    '  const bind = host === "::1" || host === "[::1]" ? "::1" : "127.0.0.1";',
    '  const server = createServer(client => {',
    '    const peer = connect(path);',
    '    peer.on("error", () => client.destroy());',
    '    client.on("error", () => peer.destroy());',
    '    client.pipe(peer).pipe(client);',
    '  });',
    '  server.once("error", reject).listen(port, bind, () => resolve(server.address().port));',
    '});',
    'for (const { path, port, host } of ' + JSON.stringify(forwards) + ') await forward(path, port, host);',
    'const extraBins = ["/usr/local/bin", "/opt/dsh/bin", "/opt/dsh/node_modules/.bin"];',
    'const currentPath = process.env.PATH ? process.env.PATH.split(":").filter(Boolean) : ["/usr/bin", "/bin"];',
    'const mergedPath = [...new Set([...currentPath, ...extraBins])].join(":");',
    'const env = { ...process.env, PATH: mergedPath };',
    ...(artifactRelayPath ? [
      'const proxy = "http://127.0.0.1:" + await forward(env.DETENT_ARTIFACT_PROXY_SOCKET, 0);',
      'env.HTTP_PROXY = env.HTTPS_PROXY = env.ALL_PROXY = proxy;',
      'env.NO_PROXY = "127.0.0.1,localhost,::1";',
      'for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) env[name.toLowerCase()] = env[name];',
    ] : []),
    zone2 ? 'spawn(process.execPath, process.argv.slice(2), { stdio: "inherit", env, cwd: env.TMPDIR })'
      : dshHostDir
      ? 'spawn(process.execPath, ["/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js", ...process.argv.slice(2)], { stdio: "inherit", env })'
      : 'spawn("dsh", process.argv.slice(2), { stdio: "inherit", env })',
    '  .on("exit", code => process.exit(code ?? 1));',
  ].join('\n');
}

export class LinuxContainerIsolationDriver implements IsolationDriver {
  readonly platform = 'linux';
  constructor(private readonly config: LinuxContainerConfig = {}) {}

  prepareLaunch(spec: IsolationSpec & { zone2?: boolean }) {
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
      const forwards = loopbackEndpoints(spec).map(({ host, port }, index) => {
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
        return { path, port, host };
      });
      let artifactRelayPath: string | undefined;
      if (spec.artifactProxySocket) {
        const targetSocket = validateArtifactProxySocket(spec.artifactProxySocket);
        artifactRelayPath = join(dir, 'artifact-relay');
        const relay = createServer(client => {
          const peer = connect({ path: targetSocket });
          peer.on('error', () => client.destroy());
          client.on('error', () => peer.destroy());
          client.pipe(peer).pipe(client);
        });
        relays.push(relay);
        relay.on('error', () => relay.close());
        relay.listen(artifactRelayPath, () => {
          try { chmodSync(artifactRelayPath!, 0o600); } catch { relay.close(); }
        });
      }
      const args = buildLinuxContainerArgs(
        { ...spec, readonlyPaths: [...spec.readonlyPaths, dir] },
        { ...this.config, ...(artifactRelayPath ? { artifactRelayPath } : {}) },
      );
      const dshHostDir = this.config.dshHostDir ?? process.env.DETENT_DSH_HOST_DIR;
      if (forwards.length || artifactRelayPath || dshHostDir || spec.zone2) {
        const entry = join(dir, 'entry.mjs');
        const node = dshHostDir && existsSync(join(dshHostDir, 'bin/node')) ? '/opt/dsh/bin/node' : 'node';
        writeFileSync(entry, linuxContainerEntry(forwards, { artifactRelayPath, dshHostDir }, spec.zone2), { mode: 0o400 });
        args.splice(-3, 3, '--entrypoint', node, args.at(-1)!, entry);
      }
      return [bin, '--host', socket, ...args];
    }, () => relays.forEach(server => server.close()));
  }
}
