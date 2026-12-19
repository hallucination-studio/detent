import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { ExecutionError, type ExecutionLease, type ExecutionLeaseSpec, type ExecutionTransport } from '../types.js';

const sbplPaths = (items: string[]) => items.map(p => `(subpath ${JSON.stringify(p)})`).join(' ');

export interface MacosSeatbeltPolicyOptions {
  workspace: string;
  tmpDir: string;
  readonlyPaths?: string[];
  helperDir: string;
  repoRoot?: string;
}

/**
 * Build a deny-by-default Seatbelt SBPL policy for the local single-user-dev Zone 3 helper.
 * Allows NO network outbound (not even proxy ports) and NO memory/credential paths;
 * permits only the workspace, private tmpDir (for /tmp/dsh-ssh-* sockets), and runtime binaries.
 */
export function buildSeatbeltHelperPolicy(opts: MacosSeatbeltPolicyOptions): string {
  const real = (p: string) => realpathSync(p);
  const workspace = real(opts.workspace);
  const tmpDir = real(opts.tmpDir);
  if (workspace === '/' || tmpDir === '/') {
    throw new ExecutionError('UNSAFE_MOUNT', 'Seatbelt writable path must not be /');
  }
  const writable = [workspace, tmpDir, '/dev/null'];
  const readonlyExtras = (opts.readonlyPaths ?? []).map(real);
  const helperDir = real(opts.helperDir);
  const readable = [
    ...writable,
    '/dev',
    '/bin',
    '/usr',
    '/System',
    '/Library',
    '/opt/homebrew',
    '/private/etc',
    '/private/var/db/timezone',
    '/private/var/db/dyld',
    '/private/preboot',
    helperDir,
    ...(opts.repoRoot ? [join(real(opts.repoRoot), 'node_modules'), join(real(opts.repoRoot), 'package.json')] : []),
    ...readonlyExtras,
  ];
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-read-data file-write*)',
    '(allow file-read-data (literal "/") ' + sbplPaths(readable) + ')',
    '(deny file-read-data (subpath "/Library/Keychains") (subpath "/private/etc/ssh") (subpath "/opt/homebrew/etc"))',
    '(allow file-read-data',
    '  (literal "/opt/homebrew/etc/openssl@3/openssl.cnf") (literal "/opt/homebrew/etc/openssl@4/openssl.cnf")',
    '  (literal "/opt/homebrew/etc/openssl@3/cert.pem") (literal "/opt/homebrew/etc/openssl@4/cert.pem")',
    '  (literal "/opt/homebrew/etc/ca-certificates/cert.pem"))',
    '(allow file-write* ' + sbplPaths(writable) + ')',
    // Allow private /tmp/dsh-ssh-* Unix domain sockets strictly for the stock helper's TLS-PSK listeners.
    '(allow file-read-data file-write* (regex #"^/private/tmp/dsh-ssh-[^/]+(/.*)?$"))',
    ...readonlyExtras.length ? ['(deny file-write* ' + sbplPaths(readonlyExtras) + ')'] : [],
    '(deny process-info* (target others))',
    '(deny signal (target others))',
    '(deny network*)',
    // Re-allow only private /tmp/dsh-ssh-* Unix sockets after global network deny.
    '(allow network-bind network-inbound network-outbound (local unix-socket (regex #"^/private/tmp/dsh-ssh-[^/]+(/.*)?$")))',
    '(allow network-outbound (remote unix-socket (regex #"^/private/tmp/dsh-ssh-[^/]+(/.*)?$")))',
  ].join('\n');
}

export interface MacosSeatbeltDriverConfig {
  helperMuxEntry: string;
  helperDir: string;
  repoRoot?: string;
}

/**
 * Local macOS Seatbelt driver for single-user-dev / Phase 1 verification.
 * Explicitly reports exclusive: 'dev-only' — multi-tenant strict isolation requires VM/container.
 */
export class MacosSeatbeltDriver {
  readonly platform = 'darwin' as const;
  constructor(private readonly config: MacosSeatbeltDriverConfig) {}

  async allocate(spec: ExecutionLeaseSpec): Promise<ExecutionLease> {
    if (process.platform !== this.platform) {
      throw new ExecutionError('MACOS_SANDBOX_REQUIRED', 'MacosSeatbeltDriver requires macOS');
    }
    const ownsTmp = spec.tmpDir === undefined;
    const tmpDir = realpathSync(spec.tmpDir ?? mkdtempSync(join(tmpdir(), 'detent-sb-')));
    const workspace = realpathSync(spec.workspace);
    const policy = buildSeatbeltHelperPolicy({
      workspace,
      tmpDir,
      readonlyPaths: spec.readonlyPaths,
      helperDir: this.config.helperDir,
      repoRoot: this.config.repoRoot,
    });

    const child = spawn('/usr/bin/sandbox-exec', ['-p', policy, '--', spec.helper.node, this.config.helperMuxEntry], {
      cwd: workspace,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: '/usr/bin:/bin:/opt/homebrew/bin',
        HOME: tmpDir,
        TMPDIR: tmpDir,
        DETENT_HELPER_ENTRY: spec.helper.helperPath,
        DETENT_HELPER_HASH: spec.helper.helperHash,
        DETENT_HELPER_TMP: '/tmp',
        ...(spec.helper.bootstrapPath ? { DETENT_PTC_BOOTSTRAP: spec.helper.bootstrapPath } : {}),
        ...(spec.helper.bootstrapHash ? { DETENT_PTC_BOOTSTRAP_HASH: spec.helper.bootstrapHash } : {}),
      },
    });
    let stderrTail = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-8192);
    });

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

    let destroyed = false;
    const destroy = async (): Promise<void> => {
      if (destroyed) return;
      destroyed = true;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>(resolve => {
          const force = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            resolve();
          }, 1500);
          force.unref?.();
          child.once('close', () => {
            clearTimeout(force);
            resolve();
          });
        });
      }
      if (ownsTmp) rmSync(tmpDir, { recursive: true, force: true });
      finishClosed();
    };

    const stream = new Duplex({
      allowHalfOpen: true,
      read() {
        child.stdout.resume();
      },
      write(chunk: Buffer | string, encoding: BufferEncoding, cb: (error?: Error | null) => void) {
        if (child.stdin.destroyed) {
          cb(new ExecutionError('TRANSPORT_CLOSED', 'Seatbelt helper stdin closed'));
          return;
        }
        if (child.stdin.write(chunk, encoding)) {
          cb();
        } else {
          child.stdin.once('drain', () => cb());
        }
      },
      final(cb: (error?: Error | null) => void) {
        child.stdin.end(() => cb());
      },
      destroy(err: Error | null, cb: (error?: Error | null) => void) {
        void destroy().finally(() => cb(err));
      },
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (!stream.push(chunk)) child.stdout.pause();
    });
    child.stdout.on('end', () => {
      stream.push(null);
    });
    child.once('error', (error: Error) => {
      stream.destroy(error);
      finishClosed();
    });
    child.once('close', () => {
      finishClosed();
      if (!stream.destroyed) stream.destroy(new ExecutionError('TRANSPORT_CLOSED', 'Seatbelt helper exited'));
    });

    const transport: ExecutionTransport = {
      stream,
      closed,
      close: async (error?: Error) => {
        await destroy();
        if (!stream.destroyed) stream.destroy(error);
        await closed;
      },
    };

    return {
      leaseId: spec.leaseId,
      level: spec.level,
      isolation: {
        boundary: 'seatbelt',
        exclusive: 'dev-only',
        workspacePrivate: true,
        networkRestricted: true,
        destructionGuaranteed: true,
      },
      transport,
      workspace,
      diagnosticTail: () => stderrTail,
      destroy,
    };
  }
}
