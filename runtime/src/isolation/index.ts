import { once } from 'node:events';
import { lstatSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect, createServer, type Socket } from 'node:net';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { assertProtectedPath, systemTempRoots } from '../runtime/colleague.js';
import { sandboxRunner } from './bwrap.js';
import { launcher, readOnlyInputs, type IsolationDriver, type IsolationSpec } from './types.js';

export type { IsolationDriver, IsolationLaunch } from './types.js';

const IMAGE_REF_RE = /^[a-zA-Z0-9][\w./:@-]*$/;
const DEFAULT_IMAGE = 'detent-dsh:0.3.0-rc.4';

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

function validateSocket(socketPath: string, error = 'UNSAFE_GATEWAY_SOCKET'): string {
  const invalid = (p: string) => !isAbsolute(p) || normalize(p) === '/' || /[,"\u0000-\u001f\u007f]/.test(p) ||
    p.split('/').some(part => part === '..' || part === '.git');
  if (invalid(socketPath)) throw Error(error);
  const real = realpathSync(socketPath);
  if (invalid(real) || real !== socketPath) throw Error(error);
  const st = lstatSync(real);
  if (st.isSymbolicLink() || !st.isSocket()) throw Error(error);
  return real;
}

const sdk = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-sdk-client/package.json');
const fromSdk = createRequire(sdk);

class LocalWorkspaceIsolationDriver implements IsolationDriver {
  constructor(
    readonly platform: 'darwin' | 'linux',
    private readonly runner?: ReturnType<typeof sandboxRunner>,
    private readonly containerSandbox = false,
  ) {}

  async prepareLaunch(spec: IsolationSpec) {
    if (this.containerSandbox && !spec.zone2) throw Error('CONTAINER_DRIVER_REQUIRES_ZONE2');
    const manifest = fromSdk.resolve('@deepseek-ai/dsh/package.json');
    const cli = fromSdk(manifest);
    if (cli.version !== fromSdk(sdk).version) throw Error('DSH_VERSION_MISMATCH');
    const sdkFile = realpathSync.native(sdk);
    const manifestFile = realpathSync.native(manifest);
    const bin = realpathSync.native(join(dirname(manifestFile), cli.bin.dsh));
    const shell = realpathSync.native(createRequire(manifestFile).resolve('@deepseek-ai/dsh-bash-sandbox'));
    const modulesRoot = dirname(dirname(dirname(sdkFile)));
    const writable = [spec.workspace, spec.sessionHome, spec.tmpDir].map(path => {
      const dir = realpathSync.native(path);
      if (dir === '/' || !lstatSync(dir).isDirectory()) throw Error('UNSAFE_MOUNT');
      return dir;
    });
    writable.push(...systemTempRoots());
    // Stage the generated shell beside a protected input, even with a custom HOME or TMPDIR.
    const launchBase = dirname(assertProtectedPath(spec.patches[0] ?? spec.instructions, writable));
    const cliDir = spec.detentCliPath ? dirname(assertProtectedPath(spec.detentCliPath, writable)) : undefined;
    for (const path of [...readOnlyInputs(spec), spec.hubDir, spec.detentCliPath,
      sdkFile, manifestFile, bin, shell, modulesRoot]) {
      if (path !== undefined) assertProtectedPath(path, writable);
    }

    const envOverrides: NodeJS.ProcessEnv = {};
    const sockets = new Set<Socket>();
    let relay: ReturnType<typeof createServer> | undefined;
    const dispose = () => {
      relay?.close();
      for (const socket of sockets) socket.destroy();
    };
    try {
      if (spec.gatewaySocket !== undefined) {
        const gateway = validateSocket(spec.gatewaySocket);
        relay = createServer(client => {
          const peer = connect(gateway);
          for (const socket of [client, peer]) {
            sockets.add(socket);
            socket.on('close', () => { sockets.delete(socket); client.destroy(); peer.destroy(); });
            socket.on('error', () => socket.destroy());
          }
          client.pipe(peer).pipe(client);
        });
        relay.listen(0, '127.0.0.1');
        await once(relay, 'listening');
        const address = relay.address();
        if (!address || typeof address === 'string') throw Error('GATEWAY_RELAY_FAILED');
        envOverrides.DETENT_GATEWAY_URL = 'http://127.0.0.1:' + address.port;
      }
      const launch = launcher(
        this.containerSandbox ? 'container-zone2' : 'local-workspace',
        shell,
        spec.zone2 ? process.execPath : bin,
        launchBase,
        cliDir,
        this.runner,
        this.containerSandbox,
      );
      return { ...launch, envOverrides: { ...launch.envOverrides, ...envOverrides }, cleanup() { dispose(); launch.cleanup(); } };
    } catch (error) {
      dispose();
      throw error;
    }
  }
}

export function assertSupportedDriver(env: NodeJS.ProcessEnv = process.env): 'darwin' | 'linux' | 'container' | undefined {
  const raw = env.DETENT_ISOLATION_DRIVER?.trim();
  if (!raw) return undefined;
  if (raw === 'worker-pool') throw Error('WORKER_POOL_DISABLED');
  if (raw === 'container') {
    if (env.DETENT_RUNTIME_MODE?.trim() !== 'zone2') throw Error('CONTAINER_DRIVER_REQUIRES_ZONE2');
    return 'container';
  }
  if (raw === 'darwin' || raw === 'linux') return raw;
  throw Error('UNSUPPORTED_ISOLATION_DRIVER');
}

export function selectIsolationDriver(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): IsolationDriver {
  const requested = assertSupportedDriver(env);
  if (platform !== 'darwin' && platform !== 'linux') throw Error('UNSUPPORTED_ISOLATION_PLATFORM');
  if (requested === 'container') {
    if (platform !== 'linux') throw Error('UNSUPPORTED_ISOLATION_DRIVER');
    return new LocalWorkspaceIsolationDriver(platform, undefined, true);
  }
  if (requested && requested !== platform) throw Error('UNSUPPORTED_ISOLATION_DRIVER');
  return new LocalWorkspaceIsolationDriver(platform, sandboxRunner(platform, env));
}
