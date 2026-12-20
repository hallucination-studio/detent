import { execFileSync, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { Duplex } from 'node:stream';
import { ExecutionError, type ExecutionLease, type ExecutionLeaseSpec, type ExecutionTransport } from '../types.js';

export interface LinuxRootlessConfig {
  dockerBin?: string;
  dockerHost?: string;
  image: string;
  helperBundleDir?: string;
  helperMuxEntry?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  tmpfsSize?: string;
}

const ALLOWED_HELPER_ENV = ['DETENT_HELPER_ENTRY', 'DETENT_HELPER_HASH', 'DETENT_PTC_BOOTSTRAP', 'DETENT_PTC_BOOTSTRAP_HASH', 'DETENT_HELPER_TMP'] as const;

function sanitizeContainerName(leaseId: string): string {
  const safe = leaseId.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 48);
  if (!safe) throw new ExecutionError('INVALID_LEASE_ID', 'leaseId must contain alphanumeric characters');
  return `detent-lease-${safe}`;
}

function validateBindPath(path: string): string {
  if (!isAbsolute(path) || normalize(path) === '/' || /[,"\r\n\0]/.test(path) ||
      path.split('/').some(part => part === '..' || part === '.git')) {
    throw new ExecutionError('UNSAFE_MOUNT', `Unsafe bind mount path: ${path}`);
  }
  return path;
}

function bindMount(src: string, dst: string, readonly: boolean): string[] {
  validateBindPath(src);
  validateBindPath(dst);
  return ['--mount', `type=bind,src=${src},dst=${dst},bind-recursive=disabled${readonly ? ',readonly' : ''}`];
}

/**
 * Build hardened Rootless Docker argv for a sibling Zone 3 helper container over stdio.
 * Zero host secrets, zero docker.sock, zero network, strict read-only helper mount.
 */
export function buildRootlessHelperArgs(
  spec: ExecutionLeaseSpec,
  config: LinuxRootlessConfig,
  containerName = sanitizeContainerName(spec.leaseId),
  resolveSource: (p: string) => string = p => realpathSync(p),
): string[] {
  if (spec.level !== 'strict-ephemeral') {
    throw new ExecutionError('UNSUPPORTED_ISOLATION_LEVEL', `linux-rootless driver supports strict-ephemeral only, got ${spec.level}`);
  }
  if (!/^[\w][\w./:@-]*$/.test(config.image)) {
    throw new ExecutionError('UNSAFE_CONTAINER_CONFIG', `Invalid container image reference: ${config.image}`);
  }
  const helperBundleDir = config.helperBundleDir ?? '/opt/detent-helper';
  const helperMuxEntry = config.helperMuxEntry ?? `${helperBundleDir}/app/dist/runtime/src/helper/main.js`;
  const nodeBin = spec.helper.node || `${helperBundleDir}/bin/node`;
  const workspaceSrc = resolveSource(validateBindPath(spec.workspace));
  const helperSrc = resolveSource(validateBindPath(helperBundleDir));
  const tmpfsSize = config.tmpfsSize ?? '512m';
  const pidsLimit = config.pidsLimit ?? 256;
  const memory = config.memory ?? '2g';
  const cpus = config.cpus ?? '2';

  const args = [
    'run', '--rm', '-i', '--pull=never',
    '--name', containerName,
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    `--pids-limit=${pidsLimit}`,
    `--memory=${memory}`,
    `--cpus=${cpus}`,
    '--tmpfs', `/tmp:rw,nosuid,nodev,size=${tmpfsSize}`,
    '--workdir', '/workspace/project',
    ...bindMount(workspaceSrc, '/workspace/project', false),
    ...bindMount(helperSrc, '/opt/detent-helper', true),
  ];

  for (const ro of new Set(spec.readonlyPaths ?? [])) {
    const resolved = resolveSource(validateBindPath(ro));
    args.push(...bindMount(resolved, resolved, true));
  }

  for (const key of ALLOWED_HELPER_ENV) {
    args.push('--env', key);
  }
  args.push('--env', 'HOME=/tmp');
  args.push('--env', 'TMPDIR=/tmp');
  args.push('--entrypoint', nodeBin, config.image, helperMuxEntry);
  return args;
}

function childToTransport(child: ReturnType<typeof spawn>, onDestroy: () => Promise<void>): ExecutionTransport {
  let closedDone = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolve => {
    resolveClosed = resolve;
  });
  const finishClosed = (): void => {
    if (closedDone) return;
    closedDone = true;
    resolveClosed();
  };

  const stream = new Duplex({
    allowHalfOpen: true,
    read() {
      child.stdout?.resume();
    },
    write(chunk: Buffer | string, encoding: BufferEncoding, cb: (error?: Error | null) => void) {
      if (!child.stdin || child.stdin.destroyed) {
        cb(new ExecutionError('TRANSPORT_CLOSED', 'Container stdin is closed'));
        return;
      }
      if (child.stdin.write(chunk, encoding)) {
        cb();
      } else {
        child.stdin.once('drain', () => cb());
      }
    },
    final(cb: (error?: Error | null) => void) {
      child.stdin?.end(() => cb());
    },
    destroy(err: Error | null, cb: (error?: Error | null) => void) {
      void onDestroy().finally(() => {
        finishClosed();
        cb(err);
      });
    },
  });

  child.stdout?.on('data', (chunk: Buffer) => {
    if (!stream.push(chunk)) child.stdout?.pause();
  });
  child.stdout?.on('end', () => {
    stream.push(null);
  });
  child.once('error', (error: Error) => {
    stream.destroy(error);
    finishClosed();
  });
  child.once('close', () => {
    finishClosed();
    if (!stream.destroyed) stream.destroy(new ExecutionError('TRANSPORT_CLOSED', 'Container helper exited'));
  });

  return {
    stream,
    closed,
    close: async (error?: Error) => {
      await onDestroy();
      if (!stream.destroyed) stream.destroy(error);
      await closed;
    },
  };
}

export class LinuxRootlessDriver {
  readonly platform = 'linux' as const;
  constructor(private readonly config: LinuxRootlessConfig) {}

  async allocate(spec: ExecutionLeaseSpec): Promise<ExecutionLease> {
    if (process.platform !== this.platform) {
      throw new ExecutionError('LINUX_CONTAINER_REQUIRED', 'LinuxRootlessDriver requires a Linux host');
    }
    const bin = this.config.dockerBin ?? '/usr/bin/docker';
    const host = this.config.dockerHost ?? `unix:///run/user/${process.getuid?.() ?? -1}/docker.sock`;
    const security = execFileSync(bin, ['--host', host, 'info', '--format', '{{json .SecurityOptions}}'], {
      env: { PATH: '/usr/bin:/bin', HOME: spec.tmpDir ?? '/tmp' },
      encoding: 'utf8',
      timeout: 5000,
    }).trim();
    if (!security.includes('name=rootless')) {
      throw new ExecutionError('ROOTLESS_DOCKER_REQUIRED', 'Rootless Docker is required for linux-rootless driver');
    }

    const containerName = sanitizeContainerName(spec.leaseId);
    const args = buildRootlessHelperArgs(spec, this.config, containerName);
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      DETENT_HELPER_ENTRY: spec.helper.helperPath,
      DETENT_HELPER_HASH: spec.helper.helperHash,
      DETENT_HELPER_TMP: '/tmp',
      ...(spec.helper.bootstrapPath ? { DETENT_PTC_BOOTSTRAP: spec.helper.bootstrapPath } : {}),
      ...(spec.helper.bootstrapHash ? { DETENT_PTC_BOOTSTRAP_HASH: spec.helper.bootstrapHash } : {}),
    };

    const child = spawn(bin, ['--host', host, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });
    let stderrTail = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-8192);
    });

    let destroyed = false;
    const destroy = async (): Promise<void> => {
      if (destroyed) return;
      destroyed = true;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
      }
      try {
        execFileSync(bin, ['--host', host, 'rm', '-f', containerName], {
          env: { PATH: '/usr/bin:/bin', HOME: spec.tmpDir ?? '/tmp' },
          timeout: 10_000,
          stdio: 'ignore',
        });
      } catch {
        // Container may already be removed by --rm.
        void 0;
      }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    };

    const transport = childToTransport(child, destroy);
    return {
      leaseId: spec.leaseId,
      level: spec.level,
      isolation: {
        boundary: 'container',
        exclusive: 'ephemeral',
        workspacePrivate: true,
        networkRestricted: true,
        destructionGuaranteed: true,
      },
      transport,
      workspace: '/workspace/project',
      diagnosticTail: () => stderrTail,
      destroy,
    };
  }
}
