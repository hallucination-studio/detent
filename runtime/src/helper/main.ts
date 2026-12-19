import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createRequire } from 'node:module';
import { createConnection, type Socket } from 'node:net';
import { join, normalize, resolve } from 'node:path';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { MuxSession } from '../execution/multiplex.js';
import {
  DEFAULT_MUX_LIMITS,
  ExecutionError,
  isValidHelperChannel,
  isValidProcessId,
} from '../execution/types.js';
import { runHelperPreflight } from './preflight.js';

const require = createRequire(import.meta.url);

export function resolveStockHelperEntry(): string {
  return process.env.DETENT_HELPER_ENTRY || require.resolve('@deepseek-ai/dsh-ssh/helper');
}

function makeStdioCarrier(): Duplex {
  const carrier = new Duplex({
    allowHalfOpen: true,
    read() {
      process.stdin.resume();
    },
    write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      if (process.stdout.write(chunk, encoding)) {
        callback();
      } else {
        process.stdout.once('drain', () => callback());
      }
    },
    final(callback: (error?: Error | null) => void) {
      callback();
    },
  });
  process.stdin.on('data', (chunk: Buffer) => {
    if (!carrier.push(chunk)) process.stdin.pause();
  });
  process.stdin.on('end', () => {
    carrier.push(null);
  });
  process.stdin.on('error', (error: Error) => {
    carrier.destroy(error);
  });
  process.stdout.on('error', (error: Error) => {
    carrier.destroy(error);
  });
  return carrier;
}

/**
 * Inspect length-prefixed helper stdout frames only to capture the canonical
 * `hello.root` directory (never mutates payload bytes).
 */
function createRootSniffer(onRoot: (root: string) => void): (chunk: Buffer) => void {
  const header = Buffer.allocUnsafe(4);
  let headerBytes = 0;
  let payload: Buffer | undefined;
  let payloadBytes = 0;
  let captured = false;

  return (chunk: Buffer) => {
    if (captured) return;
    let offset = 0;
    while (offset < chunk.length && !captured) {
      if (payload === undefined) {
        const take = Math.min(4 - headerBytes, chunk.length - offset);
        chunk.copy(header, headerBytes, offset, offset + take);
        headerBytes += take;
        offset += take;
        if (headerBytes < 4) continue;
        const size = header.readUInt32BE(0);
        if (size === 0 || size > 64 * 1024 * 1024) {
          captured = true;
          return;
        }
        payload = Buffer.allocUnsafe(size);
        payloadBytes = 0;
      }
      const take = Math.min(payload.length - payloadBytes, chunk.length - offset);
      chunk.copy(payload, payloadBytes, offset, offset + take);
      payloadBytes += take;
      offset += take;
      if (payloadBytes === payload.length) {
        const complete = payload;
        payload = undefined;
        headerBytes = 0;
        try {
          const parsed = JSON.parse(complete.toString('utf8')) as {
            type?: unknown;
            value?: { root?: unknown };
          };
          if (parsed?.type === 'result' && typeof parsed.value?.root === 'string') {
            const candidate = parsed.value.root;
            if (candidate.startsWith('/tmp/dsh-ssh-') && !/[:\r\n\0]/.test(candidate) && normalize(candidate) === candidate) {
              captured = true;
              onRoot(candidate);
            }
          }
        } catch {
          // Wait for the next frame; SshRpcPeer on Zone 2 performs strict schema validation.
          captured = false;
        }
      }
    }
  };
}

function validateSocketPath(root: string | undefined, processId: string, channel: string): string {
  if (!root) throw new ExecutionError('HELPER_PROTOCOL_MISMATCH', 'Helper root is not yet established');
  if (!isValidProcessId(processId) || !isValidHelperChannel(channel)) {
    throw new ExecutionError('MUX_PROTOCOL_ERROR', 'Invalid OPEN processId or channel');
  }
  const target = normalize(join(root, processId, channel));
  if (!target.startsWith(`${root}/`) || target !== `${root}/${processId}/${channel}`) {
    throw new ExecutionError('MUX_PROTOCOL_ERROR', 'Resolved socket path escaped helper root');
  }
  return target;
}

export interface HelperMuxOptions {
  carrier: Duplex;
  helperEntry: string;
  expectedHelperHash?: string;
  bootstrapPath?: string;
  expectedBootstrapHash?: string;
  tmpRoot?: string;
}

/**
 * Zone 3 untrusted multiplexer bridging a single bidirectional byte stream to a
 * spawned stock @deepseek-ai/dsh-ssh/helper subprocess and its private Unix sockets.
 */
export async function runHelperMux(options: HelperMuxOptions): Promise<number> {
  const preflight = runHelperPreflight({
    tmpRoot: options.tmpRoot ?? '/tmp',
    helperEntry: options.helperEntry,
    expectedHelperHash: options.expectedHelperHash,
    bootstrapPath: options.bootstrapPath,
    expectedBootstrapHash: options.expectedBootstrapHash,
  });

  let helperRoot: string | undefined;
  const sockets = new Set<Socket>();
  const sniffRoot = createRootSniffer((root) => {
    helperRoot = root;
  });

  const helper: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    ['--disable-sigusr1', preflight.helperEntry],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? preflight.tmpRoot,
        TMPDIR: process.env.TMPDIR ?? preflight.tmpRoot,
        ...(process.env.TERM ? { TERM: process.env.TERM } : {}),
        ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
      },
    },
  );
  helper.stderr.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk);
  });

  const mux = new MuxSession(options.carrier, {
    role: 'server',
    limits: DEFAULT_MUX_LIMITS,
    onOpen: async ({ processId, channel }, stream, signal) => {
      const socketPath = validateSocketPath(helperRoot, processId, channel);
      signal.throwIfAborted();
      const socket = createConnection({ path: socketPath, allowHalfOpen: true });
      sockets.add(socket);
      socket.once('close', () => {
        sockets.delete(socket);
      });
      await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          signal.removeEventListener('abort', onAbort);
          socket.off('connect', onConnect);
          socket.off('error', onError);
          socket.off('close', onClose);
        };
        const onConnect = (): void => {
          cleanup();
          resolve();
        };
        const onError = (error: Error): void => {
          cleanup();
          reject(error);
        };
        const onClose = (): void => {
          onError(new ExecutionError('OPEN_REFUSED', 'Helper stream socket closed before connect'));
        };
        const onAbort = (): void => {
          socket.destroy(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        socket.once('connect', onConnect);
        socket.once('error', onError);
        socket.once('close', onClose);
      });

      const teardown = (err?: Error): void => {
        if (!socket.destroyed) socket.destroy(err);
        if (!stream.destroyed) stream.destroy(err);
      };
      signal.addEventListener('abort', () => teardown(), { once: true });
      socket.on('error', (error: Error) => teardown(error));
      stream.on('error', (error: Error) => teardown(error));

      stream.pipe(socket, { end: true });
      socket.pipe(stream, { end: true });
    },
  });

  // Bridge RPC channel (streamId 0) <-> stock helper stdin/stdout.
  helper.stdout.on('data', (chunk: Buffer) => {
    sniffRoot(chunk);
    if (!mux.rpc.write(chunk)) {
      helper.stdout.pause();
      mux.rpc.once('drain', () => helper.stdout.resume());
    }
  });
  helper.stdout.on('end', () => {
    mux.rpc.end();
  });
  mux.rpc.on('data', (chunk: Buffer) => {
    if (!helper.stdin.write(chunk)) {
      mux.rpc.pause();
      helper.stdin.once('drain', () => mux.rpc.resume());
    }
  });
  mux.rpc.on('end', () => {
    helper.stdin.end();
  });

  const cleanup = async (): Promise<void> => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    if (helper.exitCode === null && helper.signalCode === null) {
      helper.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => {
          if (helper.exitCode === null && helper.signalCode === null) helper.kill('SIGKILL');
          resolve();
        }, 1500);
        force.unref?.();
        helper.once('close', () => {
          clearTimeout(force);
          resolve();
        });
      });
    }
    mux.destroy();
  };

  return await new Promise<number>((resolve) => {
    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      void cleanup().finally(() => resolve(code));
    };
    const onSignal = (): void => finish(0);
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(sig, onSignal);
    mux.once('close', () => finish(0));
    helper.once('error', (error: Error) => {
      process.stderr.write(`detent-helper-mux: ${error.message}\n`);
      finish(127);
    });
    helper.once('close', (code) => {
      finish(code ?? 0);
    });
  });
}

async function main(): Promise<void> {
  const code = await runHelperMux({
    carrier: makeStdioCarrier(),
    helperEntry: resolveStockHelperEntry(),
    expectedHelperHash: process.env.DETENT_HELPER_HASH,
    bootstrapPath: process.env.DETENT_PTC_BOOTSTRAP,
    expectedBootstrapHash: process.env.DETENT_PTC_BOOTSTRAP_HASH,
    tmpRoot: process.env.DETENT_HELPER_TMP || '/tmp',
  });
  process.exitCode = code;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error: unknown) => {
    const code = error instanceof ExecutionError ? error.code : 'HELPER_RUNTIME_INCOMPLETE';
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(JSON.stringify({ code, message }) + '\n');
    process.exitCode = 127;
  });
}
