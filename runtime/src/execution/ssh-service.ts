import { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import { Context, Service } from '@deepseek-ai/cordis';
import type { SshConnection } from '@deepseek-ai/dsh-ssh';
import { RemoteOperationError, SshRpcPeer, SSH_PROTOCOL_VERSION } from '@deepseek-ai/dsh-ssh/protocol';
import { helloSchema, type SshStreamEndpoint } from '@deepseek-ai/dsh-ssh/schemas';
import { z } from 'zod';
import { MuxSession } from './multiplex.js';
import { authenticateExecutionStream } from './stream-security.js';
import {
  DEFAULT_MUX_LIMITS,
  ExecutionError,
  assertSafeJsonPayload,
  isValidHelperChannel,
  isValidProcessId,
  type HelperChannel,
  type MuxLimits,
} from './types.js';

type Hello = z.infer<typeof helloSchema>;

/** Compile-time verified surface matching @deepseek-ai/dsh-ssh SshConnection.
 * Uses structural `{ parse }` for Zod so root zod@4.6.7 and nested zod@4.6.6 stay compatible. */
export type SshServiceContract = Pick<SshConnection, 'ready' | 'ptcLaunch' | 'connectStream' | 'dispose'> & {
  request<T>(
    method: string,
    params: unknown,
    result: { parse(value: unknown): T },
    signal?: AbortSignal,
    wait?: boolean,
  ): Promise<T>;
};

const sshNullSchema = z.null() as unknown as Parameters<SshRpcPeer['request']>[2];

export interface ExecutionSshConfig {
  /** Single-stream bidirectional byte transport to detent-helper-mux (Zone 3). */
  carrier: Duplex;
  /** Logical workspace path inside Zone 3 (e.g. /workspace/project). */
  workspace: string;
  /** Expected lowercase SHA-256 of the stock dsh-ssh/helper entry inside Zone 3. */
  helperHash: string;
  /** Expected launch kind reported by the remote helper. */
  launchKind?: 'node-script' | 'executable';
  /** Optional verified remote PTC bootstrap path + digest pair. */
  bootstrapPath?: string;
  bootstrapHash?: string;
  /** Administrative RPC timeout in ms (skipped when wait === true). */
  requestTimeoutMs?: number;
  /** Helper lease duration in ms; heartbeats fire at leaseMs / 3. */
  leaseMs?: number;
  /** Mux and RPC bounds (defaults to DEFAULT_MUX_LIMITS). */
  limits?: Partial<MuxLimits>;
}

/**
 * Wraps the inbound RPC byte stream to enforce maxRpcFrameBytes, pre-JSON.parse
 * nesting depth limits, and RPC frame rate limiting before SshRpcPeer parses JSON.
 */
function createGuardedRpcInput(source: Duplex, limits: MuxLimits, onViolation: (error: Error) => void): Duplex {
  const header = Buffer.allocUnsafe(4);
  let headerBytes = 0;
  let remaining = 0;
  let bodyChunks: Buffer[] = [];
  let windowStart = Date.now();
  let windowCount = 0;

  const tap = new Duplex({
    allowHalfOpen: true,
    read() {
      // Data is pushed from source listener below.
    },
    write(chunk: Buffer | string, encoding: BufferEncoding, cb: (error?: Error | null) => void) {
      source.write(chunk, encoding, cb);
    },
    final(cb: (error?: Error | null) => void) {
      source.end(cb);
    },
  });
  tap.on('error', () => undefined);

  const fail = (error: Error): void => {
    onViolation(error);
    tap.destroy(error);
  };

  source.on('data', (raw: Buffer | string) => {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    let offset = 0;
    try {
      while (offset < chunk.length) {
        if (remaining === 0) {
          const take = Math.min(4 - headerBytes, chunk.length - offset);
          chunk.copy(header, headerBytes, offset, offset + take);
          headerBytes += take;
          offset += take;
          if (headerBytes < 4) continue;
          const size = header.readUInt32BE(0);
          if (size === 0 || size > limits.maxRpcFrameBytes) {
            throw new ExecutionError('RPC_FRAME_TOO_LARGE', `Inbound RPC frame size ${size} exceeded ${limits.maxRpcFrameBytes}`);
          }
          const now = Date.now();
          if (now - windowStart >= 1000) {
            windowStart = now;
            windowCount = 0;
          }
          windowCount++;
          if (windowCount > limits.maxRpcPerSecond) {
            throw new ExecutionError('RPC_RATE_LIMIT_EXCEEDED', `Inbound RPC rate exceeded ${limits.maxRpcPerSecond}/s`);
          }
          remaining = size;
          bodyChunks = [];
          headerBytes = 0;
        }
        const take = Math.min(remaining, chunk.length - offset);
        bodyChunks.push(chunk.subarray(offset, offset + take));
        remaining -= take;
        offset += take;
        if (remaining === 0) {
          const body = bodyChunks.length === 1 ? bodyChunks[0]! : Buffer.concat(bodyChunks);
          bodyChunks = [];
          assertSafeJsonPayload(body, limits.maxJsonDepth);
          const outHeader = Buffer.allocUnsafe(4);
          outHeader.writeUInt32BE(body.length, 0);
          tap.push(outHeader);
          tap.push(body);
        }
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
  source.on('end', () => {
    tap.push(null);
  });
  source.on('error', (error: Error) => {
    tap.destroy(error);
  });
  source.on('close', () => {
    if (!tap.destroyed) tap.destroy();
  });
  return tap;
}

/**
 * Zone 2 SSH transport service (`ctx.ssh`) over a single bounded multiplexed stream.
 * Reuses stock @deepseek-ai/dsh-ssh protocol (SshRpcPeer v3) and schemas while
 * eliminating raw paths on the wire, enforcing pre-parse JSON depth & rate limits,
 * and registering zero inbound request handlers toward untrusted Zone 3.
 */
export class ExecutionSshService extends Service implements SshServiceContract {
  readonly ready: Promise<Hello>;
  readonly mux: MuxSession;
  private readonly rpc: SshRpcPeer;
  private readonly guardedRpc: Duplex;
  private readonly limits: MuxLimits;
  private readonly requestTimeoutMs: number;
  private readonly leaseMs: number;
  private readonly launchKind: 'node-script' | 'executable';
  private readonly lifetime = new AbortController();
  private readonly sockets = new Set<Socket>();
  private readonly processStreams = new Map<string, Set<HelperChannel>>();
  private readonly endpointToProcess = new Map<string, { processId: string; channel: HelperChannel }>();
  private remote: Hello | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private closed = false;
  private failure: Error | undefined;
  private disposal: Promise<void> | undefined;

  constructor(ctx: Context, private readonly config: ExecutionSshConfig) {
    super(ctx, 'ssh');
    if (!/^[0-9a-f]{64}$/.test(config.helperHash)) {
      throw new ExecutionError('HELPER_PROTOCOL_MISMATCH', 'helperHash must be a 64-character lowercase hex SHA-256');
    }
    if ((config.bootstrapPath === undefined) !== (config.bootstrapHash === undefined)) {
      throw new ExecutionError('PTC_UNAVAILABLE', 'bootstrapPath and bootstrapHash must be paired');
    }
    if (config.bootstrapHash !== undefined && !/^[0-9a-f]{64}$/.test(config.bootstrapHash)) {
      throw new ExecutionError('PTC_UNAVAILABLE', 'bootstrapHash must be a 64-character lowercase hex SHA-256');
    }
    this.limits = { ...DEFAULT_MUX_LIMITS, ...config.limits };
    this.requestTimeoutMs = config.requestTimeoutMs ?? 30_000;
    this.leaseMs = Math.max(3000, Math.min(600_000, config.leaseMs ?? 30_000));
    this.launchKind = config.launchKind ?? 'node-script';

    // Zone 2 never accepts inbound OPEN frames or RPC requests from untrusted Zone 3.
    this.mux = new MuxSession(config.carrier, { role: 'client', limits: this.limits });
    this.guardedRpc = createGuardedRpcInput(this.mux.rpc, this.limits, (error) => {
      this.fail(error);
    });
    // Explicitly omit the 5th `handler` argument so Zone 3 cannot invoke Zone 2 methods.
    this.rpc = new SshRpcPeer(this.guardedRpc, this.mux.rpc, this.limits.maxRpcFrameBytes, this.limits.maxPendingRpc);
    this.rpc.once('closed', (error: unknown) => {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    });
    this.mux.once('close', (error: Error) => {
      this.fail(error);
    });

    this.ready = this.start();
    void this.ready.catch((error: unknown) => {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    });
    ctx.effect(() => () => this.dispose());
  }

  async [Service.init](): Promise<void> {
    await this.ready;
  }

  get ptcLaunch(): { kind: 'embedded'; executable: string } | { kind: 'node-script'; executable: string; bootstrapPath: string } {
    if (this.remote === undefined) throw new ExecutionError('PTC_UNAVAILABLE', 'SSH helper is not ready');
    if (this.launchKind === 'executable') {
      return { kind: 'embedded', executable: this.remote.executable };
    }
    if (this.config.bootstrapPath === undefined || this.remote.bootstrapHash !== this.config.bootstrapHash) {
      throw new ExecutionError('PTC_UNAVAILABLE', 'Remote PTC requires a verified bootstrapPath and bootstrapHash');
    }
    return { kind: 'node-script', executable: this.remote.executable, bootstrapPath: this.config.bootstrapPath };
  }

  /**
   * Forward one helper RPC call. Never replays ambiguous mutations on transport loss.
   * When wait === true, the administrative requestTimeoutMs deadline is skipped while
   * still remaining bound to the lease lifetime and optional caller AbortSignal.
   */
  async request<T>(
    method: string,
    params: unknown,
    result: { parse(value: unknown): T },
    signal?: AbortSignal,
    wait: boolean = false,
  ): Promise<T> {
    this.assertOpen();
    await this.ready;
    this.assertOpen();
    const signals: AbortSignal[] = [this.lifetime.signal];
    if (signal !== undefined) signals.push(signal);
    if (!wait) signals.push(AbortSignal.timeout(this.requestTimeoutMs));
    const bounded = AbortSignal.any(signals);
    const response = await this.rpc.request(
      method,
      params,
      result as unknown as Parameters<SshRpcPeer['request']>[2],
      bounded,
    ) as T;
    this.trackProcessMapping(method, params, response);
    return response;
  }

  /**
   * Open one TLS-PSK authenticated virtual stream over the single mux transport.
   * Derives (processId, channel) strictly from hello.root + tracked process.prepare mappings.
   */
  async connectStream(endpoint: SshStreamEndpoint, signal?: AbortSignal): Promise<Socket> {
    const hello = await this.ready;
    this.assertOpen();
    const combined = signal === undefined ? this.lifetime.signal : AbortSignal.any([signal, this.lifetime.signal]);
    combined.throwIfAborted();
    const target = this.resolveEndpoint(hello, endpoint.path);
    const rawStream = await this.mux.openStream(target.processId, target.channel, combined);
    try {
      const authenticated = await authenticateExecutionStream(
        rawStream,
        endpoint.capability,
        this.requestTimeoutMs,
        combined,
      );
      this.sockets.add(authenticated);
      authenticated.on('error', () => {
        authenticated.destroy();
      });
      authenticated.once('close', () => {
        this.sockets.delete(authenticated);
      });
      return authenticated;
    } catch (error) {
      rawStream.destroy();
      throw error;
    }
  }

  dispose(): Promise<void> {
    this.disposal ??= this.disposeOnce();
    return this.disposal;
  }

  private async start(): Promise<Hello> {
    const hello = await this.rpc.request(
      'hello',
      {
        protocol: SSH_PROTOCOL_VERSION,
        workspace: this.config.workspace,
        leaseMs: this.leaseMs,
        ...(this.config.bootstrapPath === undefined ? {} : { bootstrapPath: this.config.bootstrapPath }),
      },
      helloSchema,
      AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.requestTimeoutMs)]),
    );
    if (hello.protocol !== SSH_PROTOCOL_VERSION) {
      throw new ExecutionError('HELPER_PROTOCOL_MISMATCH', `Expected SSH protocol ${SSH_PROTOCOL_VERSION}, got ${hello.protocol}`);
    }
    if (hello.hash !== this.config.helperHash) {
      throw new ExecutionError('HELPER_PROTOCOL_MISMATCH', 'Remote helper digest differs from configured helperHash');
    }
    if (hello.kind !== this.launchKind) {
      throw new ExecutionError('HELPER_PROTOCOL_MISMATCH', `Expected helper kind ${this.launchKind}, got ${hello.kind}`);
    }
    if (this.config.bootstrapHash !== undefined && hello.bootstrapHash !== this.config.bootstrapHash) {
      throw new ExecutionError('PTC_UNAVAILABLE', 'Remote PTC bootstrap digest differs from configured bootstrapHash');
    }
    this.remote = hello;
    this.mux.startKeepalive();
    let heartbeatPending: Promise<unknown> | undefined;
    this.heartbeat = setInterval(() => {
      if (this.closed || this.failure !== undefined) return;
      heartbeatPending ??= this.rpc
        .request('heartbeat', {}, sshNullSchema, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(Math.floor(this.leaseMs / 2))]))
        .catch((error: unknown) => {
          this.fail(error instanceof Error ? error : new Error(String(error)));
        })
        .finally(() => {
          heartbeatPending = undefined;
        });
    }, Math.floor(this.leaseMs / 3));
    this.heartbeat.unref?.();
    return hello;
  }

  private trackProcessMapping(method: string, params: unknown, response: unknown): void {
    if (method === 'process.prepare' && typeof response === 'object' && response !== null) {
      const record = response as { id?: unknown; streams?: Record<string, { path?: unknown }> };
      if (typeof record.id === 'string' && isValidProcessId(record.id) && record.streams && typeof record.streams === 'object') {
        const channels = new Set<HelperChannel>();
        for (const [channel, endpoint] of Object.entries(record.streams)) {
          if (isValidHelperChannel(channel) && typeof endpoint?.path === 'string') {
            channels.add(channel);
            this.endpointToProcess.set(endpoint.path, { processId: record.id, channel });
          }
        }
        this.processStreams.set(record.id, channels);
      }
      return;
    }
    if ((method === 'process.done' || method === 'process.terminate') && typeof params === 'object' && params !== null) {
      const id = (params as { id?: unknown }).id;
      if (typeof id === 'string') {
        this.processStreams.delete(id);
        for (const [path, mapping] of this.endpointToProcess) {
          if (mapping.processId === id) this.endpointToProcess.delete(path);
        }
      }
    }
  }

  private resolveEndpoint(hello: Hello, remotePath: string): { processId: string; channel: HelperChannel } {
    if (/[:\r\n\0]/u.test(remotePath) || !remotePath.startsWith(`${hello.root}/`)) {
      throw new ExecutionError('INVALID_STREAM_ENDPOINT', 'Helper returned a stream path outside hello.root');
    }
    const mapped = this.endpointToProcess.get(remotePath);
    if (!mapped) {
      throw new ExecutionError('INVALID_STREAM_ENDPOINT', 'Helper stream path is not registered to a prepared process');
    }
    const expected = `${hello.root}/${mapped.processId}/${mapped.channel}`;
    if (remotePath !== expected) {
      throw new ExecutionError('INVALID_STREAM_ENDPOINT', 'Helper stream path failed canonical root/processId/channel verification');
    }
    return mapped;
  }

  private assertOpen(): void {
    if (this.closed) throw new ExecutionError('SSH_CLOSED', 'Execution SSH service is closed');
    if (this.failure !== undefined) throw this.failure;
  }

  private fail(error: Error): void {
    if (this.failure !== undefined) return;
    this.failure = error;
    this.lifetime.abort(error);
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
    this.rpc.close(error);
    for (const socket of [...this.sockets].reverse()) socket.destroy(error);
    this.sockets.clear();
    this.processStreams.clear();
    this.endpointToProcess.clear();
    this.mux.destroy(error);
  }

  private async disposeOnce(): Promise<void> {
    this.closed = true;
    this.lifetime.abort(new ExecutionError('SSH_CLOSED', 'Execution SSH service is closing'));
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
    try {
      await this.ready.catch(() => undefined);
      if (this.failure === undefined) {
        await this.rpc.request('close', {}, sshNullSchema, AbortSignal.timeout(Math.min(5000, this.requestTimeoutMs))).catch(() => undefined);
      }
    } finally {
      this.rpc.close();
      const closes = [...this.sockets].reverse().map(socket => new Promise<void>(resolve => {
        if (socket.closed) resolve();
        else {
          socket.once('close', () => resolve());
          socket.destroy();
        }
      }));
      this.mux.close();
      await Promise.all(closes);
      this.mux.destroy();
      this.processStreams.clear();
      this.endpointToProcess.clear();
    }
  }
}

export { RemoteOperationError };
