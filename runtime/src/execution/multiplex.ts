import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';
import {
  DEFAULT_MUX_LIMITS,
  ExecutionError,
  MUX_FRAME_TYPE,
  MUX_RESET_CODE,
  isValidHelperChannel,
  isValidProcessId,
  type HelperChannel,
  type MuxFrameType,
  type MuxLimits,
} from './types.js';

const HEADER_BYTES = 9;
const MAX_OPEN_PAYLOAD_BYTES = 256;
const MAX_ERROR_PAYLOAD_BYTES = 1024;
const VALID_TYPES = new Set<number>(Object.values(MUX_FRAME_TYPE));

interface OpenRequest {
  processId: string;
  channel: HelperChannel;
}

interface OutboundFrame {
  type: MuxFrameType;
  streamId: number;
  payload: Buffer;
}

interface StreamState {
  readonly id: number;
  readonly duplex: Duplex;
  sendCredit: number;
  recvCredit: number;
  pendingRead: Buffer[];
  pendingReadBytes: number;
  remoteEnded: boolean;
  localEnded: boolean;
  closed: boolean;
  waitingSend: Array<{ resolve(): void; reject(err: Error): void }>;
  openWaiter?: { resolve(): void; reject(err: Error): void };
}

export interface MuxSessionOptions {
  role: 'client' | 'server';
  limits?: Partial<MuxLimits>;
  onOpen?: (req: OpenRequest, stream: Duplex, signal: AbortSignal) => Promise<void>;
}

/**
 * Single-stream bounded binary multiplexer with credit-based flow control,
 * allowHalfOpen independent FIN/RESET, reserved priority control queue for
 * PING/PONG/CLOSE/RESET, and a dedicated RPC byte channel on streamId 0.
 *
 * Wire protocol carries only OPEN(processId, channel) — never raw filesystem paths.
 */
export class MuxSession extends EventEmitter {
  readonly limits: MuxLimits;
  readonly rpc: Duplex;
  private readonly role: 'client' | 'server';
  private readonly onOpen?: MuxSessionOptions['onOpen'];
  private readonly streams = new Map<number, StreamState>();
  private readonly streamControllers = new Map<number, AbortController>();
  private readonly controlQueue: OutboundFrame[] = [];
  private readonly dataQueue: OutboundFrame[] = [];
  private readonly rpcPendingReads: Buffer[] = [];
  private rpcPendingBytes = 0;
  private rpcRecvCredit: number;
  private rpcSendCredit: number;
  private rpcWaitingSend: Array<{ resolve(): void; reject(err: Error): void }> = [];
  private allocatedRecvCredit = 0;
  private nextClientStreamId = 1;
  private nextPingNonce = 1;
  private pendingPings = new Map<number, { resolve(): void; reject(err: Error): void; timer: NodeJS.Timeout }>();
  private flushing = false;
  private closed = false;
  private failure: Error | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private readonly writeWaiters = new Set<() => void>();

  constructor(private readonly carrier: Duplex, options: MuxSessionOptions) {
    super();
    this.role = options.role;
    this.limits = { ...DEFAULT_MUX_LIMITS, ...options.limits };
    this.onOpen = options.onOpen;
    this.rpcRecvCredit = this.limits.maxConnectionCredit;
    this.rpcSendCredit = this.limits.maxConnectionCredit;

    this.rpc = new Duplex({
      allowHalfOpen: true,
      read: () => {
        this.drainRpcReads();
      },
      write: (chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        void this.writeRpc(buf).then(() => callback(), error => callback(error as Error));
      },
      final: (callback: (error?: Error | null) => void) => {
        callback();
      },
    });
    this.rpc.on('error', () => undefined);

    carrier.on('error', (error: Error) => {
      this.destroy(error);
    });
    carrier.on('close', () => {
      this.destroy(new ExecutionError('MUX_CLOSED', 'Execution mux transport closed'));
    });

    void this.readLoop().catch((error: unknown) => {
      this.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  }

  get activeStreamCount(): number {
    return this.streams.size;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  startKeepalive(): void {
    if (this.pingTimer !== undefined || this.closed) return;
    if (this.limits.pingIntervalMs <= 0) return;
    this.pingTimer = setInterval(() => {
      if (this.closed) return;
      void this.ping(this.limits.pingTimeoutMs).catch((error: unknown) => {
        this.destroy(error instanceof Error ? error : new Error(String(error)));
      });
    }, this.limits.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  async ping(timeoutMs = this.limits.pingTimeoutMs): Promise<void> {
    if (this.closed) throw this.failure ?? new ExecutionError('MUX_CLOSED', 'Mux session is closed');
    const nonce = this.nextPingNonce++;
    if (this.nextPingNonce > 0x7fffffff) this.nextPingNonce = 1;
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt32BE(nonce, 0);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(nonce);
        reject(new ExecutionError('MUX_PING_TIMEOUT', `Mux keepalive ping ${nonce} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingPings.set(nonce, { resolve, reject, timer });
      this.enqueueControl(MUX_FRAME_TYPE.PING, 0, payload);
    });
  }

  async openStream(processId: string, channel: HelperChannel, signal?: AbortSignal): Promise<Duplex> {
    if (this.role !== 'client') throw new ExecutionError('MUX_PROTOCOL_ERROR', 'Only client may open data streams');
    if (!isValidProcessId(processId) || !isValidHelperChannel(channel)) {
      throw new ExecutionError('MUX_PROTOCOL_ERROR', 'Invalid processId or channel for OPEN');
    }
    if (this.closed) throw this.failure ?? new ExecutionError('MUX_CLOSED', 'Mux session is closed');
    signal?.throwIfAborted();
    if (this.streams.size >= this.limits.maxActiveStreams) {
      throw new ExecutionError('MUX_LIMIT_EXCEEDED', `Mux active stream limit ${this.limits.maxActiveStreams} reached`);
    }
    if (this.allocatedRecvCredit + this.limits.initialStreamCredit > this.limits.maxConnectionCredit) {
      throw new ExecutionError('MUX_CREDIT_EXCEEDED', 'Mux aggregate connection credit exhausted');
    }

    const streamId = this.nextClientStreamId;
    this.nextClientStreamId += 2;
    if (this.nextClientStreamId > 0xfffffffe) {
      throw new ExecutionError('MUX_LIMIT_EXCEEDED', 'Mux streamId space exhausted');
    }

    const state = this.createStream(streamId);
    const payload = Buffer.from(JSON.stringify({ processId, channel }), 'utf8');
    if (payload.length > MAX_OPEN_PAYLOAD_BYTES) {
      this.removeStream(streamId);
      throw new ExecutionError('MUX_PROTOCOL_ERROR', 'OPEN payload exceeded maximum size');
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        if (state.openWaiter) {
          state.openWaiter = undefined;
          this.enqueueControl(MUX_FRAME_TYPE.RESET, streamId, resetPayload(MUX_RESET_CODE.CANCELLED));
          this.removeStream(streamId, new ExecutionError('MUX_CANCELLED', 'Stream open cancelled'));
          reject(signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? 'aborted')));
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      state.openWaiter = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (err: Error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      };
      this.enqueueControl(MUX_FRAME_TYPE.OPEN, streamId, payload);
    });
    return state.duplex;
  }

  close(): void {
    if (this.closed) return;
    this.enqueueControl(MUX_FRAME_TYPE.CLOSE, 0, Buffer.alloc(0));
    const timer = setTimeout(() => {
      this.destroy(new ExecutionError('MUX_CLOSED', 'Mux session closed gracefully'));
    }, 250);
    timer.unref?.();
    this.once('close', () => clearTimeout(timer));
  }

  destroy(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    const reason = error ?? new ExecutionError('MUX_CLOSED', 'Mux session closed');
    this.failure = reason;
    if (this.pingTimer !== undefined) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
    for (const ping of this.pendingPings.values()) {
      clearTimeout(ping.timer);
      ping.reject(reason);
    }
    this.pendingPings.clear();
    for (const waiter of this.rpcWaitingSend.splice(0)) waiter.reject(reason);
    for (const controller of this.streamControllers.values()) controller.abort(reason);
    this.streamControllers.clear();
    for (const id of [...this.streams.keys()]) {
      this.removeStream(id, reason);
    }
    this.controlQueue.length = 0;
    this.dataQueue.length = 0;
    for (const wake of this.writeWaiters) wake();
    this.writeWaiters.clear();
    this.rpc.destroy(reason);
    this.carrier.destroy();
    this.emit('close', reason);
  }

  private createStream(streamId: number): StreamState {
    const initialCredit = this.limits.initialStreamCredit;
    this.allocatedRecvCredit += initialCredit;
    const state: StreamState = {
      id: streamId,
      sendCredit: initialCredit,
      recvCredit: initialCredit,
      pendingRead: [],
      pendingReadBytes: 0,
      remoteEnded: false,
      localEnded: false,
      closed: false,
      waitingSend: [],
      duplex: undefined as unknown as Duplex,
    };

    const duplex = new Duplex({
      allowHalfOpen: true,
      read: () => {
        this.drainStreamReads(state);
      },
      write: (chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        void this.writeStreamData(state, buf).then(() => callback(), error => callback(error as Error));
      },
      final: (callback: (error?: Error | null) => void) => {
        if (!state.localEnded && !state.closed) {
          state.localEnded = true;
          this.enqueueControl(MUX_FRAME_TYPE.FIN, streamId, Buffer.alloc(0));
          this.maybeCleanupStream(state);
        }
        callback();
      },
      destroy: (err: Error | null, callback: (error?: Error | null) => void) => {
        if (!state.closed) {
          this.enqueueControl(MUX_FRAME_TYPE.RESET, streamId, resetPayload(MUX_RESET_CODE.CANCELLED));
          this.removeStream(streamId, err ?? undefined);
        }
        callback(err);
      },
    });
    duplex.on('error', () => undefined);
    (state as { duplex: Duplex }).duplex = duplex;
    this.streams.set(streamId, state);
    return state;
  }

  private removeStream(streamId: number, error?: Error): void {
    const state = this.streams.get(streamId);
    if (!state) return;
    this.streams.delete(streamId);
    state.closed = true;
    this.allocatedRecvCredit = Math.max(0, this.allocatedRecvCredit - this.limits.initialStreamCredit);
    const controller = this.streamControllers.get(streamId);
    if (controller) {
      this.streamControllers.delete(streamId);
      controller.abort(error);
    }
    if (state.openWaiter) {
      const waiter = state.openWaiter;
      state.openWaiter = undefined;
      waiter.reject(error ?? new ExecutionError('MUX_CLOSED', 'Stream closed before OPEN_OK'));
    }
    for (const waiter of state.waitingSend.splice(0)) {
      waiter.reject(error ?? new ExecutionError('MUX_STREAM_CLOSED', 'Stream closed'));
    }
    state.pendingRead.length = 0;
    state.pendingReadBytes = 0;
    if (error) {
      if (!state.duplex.destroyed) state.duplex.destroy(error);
    } else if (!state.remoteEnded && !state.duplex.destroyed) {
      state.remoteEnded = true;
      state.duplex.push(null);
    }
  }

  private maybeCleanupStream(state: StreamState): void {
    if (state.closed) return;
    if (state.localEnded && state.remoteEnded && state.pendingReadBytes === 0) {
      this.removeStream(state.id);
    }
  }

  private drainStreamReads(state: StreamState): void {
    if (state.closed) return;
    let consumed = 0;
    while (state.pendingRead.length > 0) {
      const chunk = state.pendingRead[0]!;
      state.pendingRead.shift();
      state.pendingReadBytes -= chunk.length;
      consumed += chunk.length;
      const keepGoing = state.duplex.push(chunk);
      if (!keepGoing) break;
    }
    if (consumed > 0) {
      state.recvCredit += consumed;
      this.enqueueControl(MUX_FRAME_TYPE.WINDOW_UPDATE, state.id, windowPayload(consumed));
    }
    if (state.pendingRead.length === 0 && state.remoteEnded) {
      state.duplex.push(null);
      this.maybeCleanupStream(state);
    }
  }

  private drainRpcReads(): void {
    if (this.closed) return;
    let consumed = 0;
    while (this.rpcPendingReads.length > 0) {
      const chunk = this.rpcPendingReads.shift()!;
      this.rpcPendingBytes -= chunk.length;
      consumed += chunk.length;
      if (!this.rpc.push(chunk)) break;
    }
    if (consumed > 0) {
      this.rpcRecvCredit += consumed;
      this.enqueueControl(MUX_FRAME_TYPE.WINDOW_UPDATE, 0, windowPayload(consumed));
    }
  }

  private async writeStreamData(state: StreamState, data: Buffer): Promise<void> {
    let offset = 0;
    while (offset < data.length) {
      if (this.closed || state.closed) {
        throw this.failure ?? new ExecutionError('MUX_STREAM_CLOSED', 'Stream closed while writing');
      }
      if (state.sendCredit <= 0) {
        await new Promise<void>((resolve, reject) => {
          state.waitingSend.push({ resolve, reject });
        });
        continue;
      }
      const size = Math.min(data.length - offset, this.limits.maxDataFrameBytes, state.sendCredit);
      const slice = data.subarray(offset, offset + size);
      state.sendCredit -= size;
      offset += size;
      this.enqueueData(MUX_FRAME_TYPE.DATA, state.id, slice);
      await this.waitForQueueRoom();
    }
  }

  private async writeRpc(data: Buffer): Promise<void> {
    let offset = 0;
    while (offset < data.length) {
      if (this.closed) {
        throw this.failure ?? new ExecutionError('MUX_CLOSED', 'Mux session closed while writing RPC');
      }
      if (this.rpcSendCredit <= 0) {
        await new Promise<void>((resolve, reject) => {
          this.rpcWaitingSend.push({ resolve, reject });
        });
        continue;
      }
      const size = Math.min(data.length - offset, this.limits.maxDataFrameBytes, this.rpcSendCredit);
      const slice = data.subarray(offset, offset + size);
      this.rpcSendCredit -= size;
      offset += size;
      this.enqueueData(MUX_FRAME_TYPE.RPC, 0, slice);
      await this.waitForQueueRoom();
    }
  }

  private async waitForQueueRoom(): Promise<void> {
    const maxQueued = 64;
    while (!this.closed && this.dataQueue.length >= maxQueued) {
      await new Promise<void>(resolve => this.writeWaiters.add(resolve));
    }
  }

  private enqueueControl(type: MuxFrameType, streamId: number, payload: Buffer): void {
    if (this.closed) return;
    this.controlQueue.push({ type, streamId, payload });
    this.scheduleFlush();
  }

  private enqueueData(type: MuxFrameType, streamId: number, payload: Buffer): void {
    if (this.closed) return;
    this.dataQueue.push({ type, streamId, payload });
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushing || this.closed) return;
    this.flushing = true;
    void this.flushLoop().finally(() => {
      this.flushing = false;
      if (!this.closed && (this.controlQueue.length > 0 || this.dataQueue.length > 0)) {
        this.scheduleFlush();
      }
    });
  }

  private async flushLoop(): Promise<void> {
    while (!this.closed) {
      const frame = this.controlQueue.shift() ?? this.dataQueue.shift();
      if (!frame) break;
      if (this.dataQueue.length < 32 && this.writeWaiters.size > 0) {
        for (const wake of this.writeWaiters) wake();
        this.writeWaiters.clear();
      }
      const header = Buffer.allocUnsafe(HEADER_BYTES);
      header.writeUInt8(frame.type, 0);
      header.writeUInt32BE(frame.streamId, 1);
      header.writeUInt32BE(frame.payload.length, 5);
      const ok = this.carrier.write(frame.payload.length > 0 ? Buffer.concat([header, frame.payload]) : header);
      if (!ok) {
        await new Promise<void>((resolve, reject) => {
          const cleanup = (): void => {
            this.carrier.off('drain', onDrain);
            this.off('close', onClose);
          };
          const onDrain = (): void => {
            cleanup();
            resolve();
          };
          const onClose = (error: Error): void => {
            cleanup();
            reject(error);
          };
          this.carrier.once('drain', onDrain);
          this.once('close', onClose);
          if (this.closed) onClose(this.failure ?? new ExecutionError('MUX_CLOSED', 'Mux closed'));
        });
      }
    }
  }

  private async readLoop(): Promise<void> {
    const header = Buffer.allocUnsafe(HEADER_BYTES);
    let headerBytes = 0;
    let frameType = 0;
    let streamId = 0;
    let payload: Buffer | undefined;
    let payloadBytes = 0;

    for await (const raw of this.carrier) {
      const chunk: Buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      let offset = 0;
      while (offset < chunk.length) {
        if (payload === undefined) {
          const take = Math.min(HEADER_BYTES - headerBytes, chunk.length - offset);
          chunk.copy(header, headerBytes, offset, offset + take);
          headerBytes += take;
          offset += take;
          if (headerBytes < HEADER_BYTES) continue;
          frameType = header.readUInt8(0);
          streamId = header.readUInt32BE(1);
          const length = header.readUInt32BE(5);
          if (!VALID_TYPES.has(frameType)) {
            throw new ExecutionError('MUX_PROTOCOL_ERROR', `Unknown mux frame type ${frameType}`);
          }
          const maxLen = this.maxPayloadForType(frameType as MuxFrameType);
          if (length > maxLen) {
            throw new ExecutionError('MUX_FRAME_TOO_LARGE', `Mux frame ${frameType} size ${length} exceeded ${maxLen}`);
          }
          if (length === 0) {
            headerBytes = 0;
            this.handleFrame(frameType as MuxFrameType, streamId, Buffer.alloc(0));
            continue;
          }
          payload = Buffer.allocUnsafe(length);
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
          this.handleFrame(frameType as MuxFrameType, streamId, complete);
        }
      }
    }
    throw new ExecutionError('MUX_CLOSED', 'Execution mux transport ended unexpectedly');
  }

  private maxPayloadForType(type: MuxFrameType): number {
    switch (type) {
      case MUX_FRAME_TYPE.DATA:
      case MUX_FRAME_TYPE.RPC:
        return this.limits.maxDataFrameBytes;
      case MUX_FRAME_TYPE.OPEN:
        return MAX_OPEN_PAYLOAD_BYTES;
      case MUX_FRAME_TYPE.OPEN_ERR:
        return MAX_ERROR_PAYLOAD_BYTES;
      case MUX_FRAME_TYPE.WINDOW_UPDATE:
      case MUX_FRAME_TYPE.PING:
      case MUX_FRAME_TYPE.PONG:
        return 4;
      case MUX_FRAME_TYPE.RESET:
        return 2;
      case MUX_FRAME_TYPE.OPEN_OK:
      case MUX_FRAME_TYPE.FIN:
      case MUX_FRAME_TYPE.CLOSE:
        return 0;
    }
  }

  private handleFrame(type: MuxFrameType, streamId: number, payload: Buffer): void {
    switch (type) {
      case MUX_FRAME_TYPE.PING: {
        if (streamId !== 0 || payload.length !== 4) throw new ExecutionError('MUX_PROTOCOL_ERROR', 'Invalid PING frame');
        this.enqueueControl(MUX_FRAME_TYPE.PONG, 0, payload);
        return;
      }
      case MUX_FRAME_TYPE.PONG: {
        if (streamId !== 0 || payload.length !== 4) throw new ExecutionError('MUX_PROTOCOL_ERROR', 'Invalid PONG frame');
        const nonce = payload.readUInt32BE(0);
        const pending = this.pendingPings.get(nonce);
        if (pending) {
          this.pendingPings.delete(nonce);
          clearTimeout(pending.timer);
          pending.resolve();
        }
        return;
      }
      case MUX_FRAME_TYPE.CLOSE: {
        if (streamId !== 0) throw new ExecutionError('MUX_PROTOCOL_ERROR', 'CLOSE must use streamId 0');
        this.destroy(new ExecutionError('MUX_CLOSED', 'Peer closed mux session'));
        return;
      }
      case MUX_FRAME_TYPE.RPC: {
        if (streamId !== 0) throw new ExecutionError('MUX_PROTOCOL_ERROR', 'RPC must use streamId 0');
        if (payload.length > this.rpcRecvCredit) {
          throw new ExecutionError('MUX_CREDIT_EXCEEDED', 'Peer exceeded RPC receive credit');
        }
        this.rpcRecvCredit -= payload.length;
        this.rpcPendingReads.push(payload);
        this.rpcPendingBytes += payload.length;
        this.drainRpcReads();
        return;
      }
      case MUX_FRAME_TYPE.WINDOW_UPDATE: {
        if (payload.length !== 4) throw new ExecutionError('MUX_PROTOCOL_ERROR', 'Invalid WINDOW_UPDATE frame');
        const delta = payload.readUInt32BE(0);
        if (delta === 0) throw new ExecutionError('MUX_PROTOCOL_ERROR', 'Zero WINDOW_UPDATE delta');
        if (streamId === 0) {
          if (this.rpcSendCredit + delta > this.limits.maxConnectionCredit * 2) {
            throw new ExecutionError('MUX_CREDIT_EXCEEDED', 'RPC window update exceeded bound');
          }
          this.rpcSendCredit += delta;
          for (const waiter of this.rpcWaitingSend.splice(0)) waiter.resolve();
          return;
        }
        const state = this.streams.get(streamId);
        if (!state || state.closed) return;
        if (state.sendCredit + delta > this.limits.initialStreamCredit * 2) {
          throw new ExecutionError('MUX_CREDIT_EXCEEDED', 'Stream window update exceeded bound');
        }
        state.sendCredit += delta;
        for (const waiter of state.waitingSend.splice(0)) waiter.resolve();
        return;
      }
      case MUX_FRAME_TYPE.OPEN: {
        if (this.role !== 'server' || !this.onOpen) {
          throw new ExecutionError('MUX_PROTOCOL_ERROR', 'Unexpected OPEN frame');
        }
        if (streamId === 0 || streamId % 2 === 0 || this.streams.has(streamId)) {
          throw new ExecutionError('MUX_PROTOCOL_ERROR', `Invalid client streamId ${streamId}`);
        }
        if (this.streams.size >= this.limits.maxActiveStreams ||
            this.allocatedRecvCredit + this.limits.initialStreamCredit > this.limits.maxConnectionCredit) {
          this.enqueueControl(MUX_FRAME_TYPE.OPEN_ERR, streamId, errorPayload('MUX_LIMIT_EXCEEDED', 'Stream capacity reached'));
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(payload.toString('utf8'));
        } catch {
          this.enqueueControl(MUX_FRAME_TYPE.OPEN_ERR, streamId, errorPayload('MUX_PROTOCOL_ERROR', 'Malformed OPEN payload'));
          return;
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          this.enqueueControl(MUX_FRAME_TYPE.OPEN_ERR, streamId, errorPayload('MUX_PROTOCOL_ERROR', 'OPEN payload must be an object'));
          return;
        }
        const record = parsed as Record<string, unknown>;
        const keys = Object.keys(record);
        if (keys.length !== 2 || typeof record.processId !== 'string' || typeof record.channel !== 'string' ||
            !isValidProcessId(record.processId) || !isValidHelperChannel(record.channel)) {
          this.enqueueControl(MUX_FRAME_TYPE.OPEN_ERR, streamId, errorPayload('MUX_PROTOCOL_ERROR', 'Invalid OPEN processId or channel'));
          return;
        }
        const state = this.createStream(streamId);
        const controller = new AbortController();
        this.streamControllers.set(streamId, controller);
        void this.onOpen({ processId: record.processId, channel: record.channel }, state.duplex, controller.signal).then(
          () => {
            if (!state.closed) this.enqueueControl(MUX_FRAME_TYPE.OPEN_OK, streamId, Buffer.alloc(0));
          },
          (error: unknown) => {
            const code = error instanceof ExecutionError ? error.code : 'OPEN_REFUSED';
            const message = error instanceof Error ? error.message.slice(0, 256) : 'Stream open failed';
            if (!state.closed) {
              this.enqueueControl(MUX_FRAME_TYPE.OPEN_ERR, streamId, errorPayload(code, message));
              this.removeStream(streamId, error instanceof Error ? error : new Error(message));
            }
          },
        );
        return;
      }
      case MUX_FRAME_TYPE.OPEN_OK: {
        const state = this.streams.get(streamId);
        if (!state || !state.openWaiter) return;
        const waiter = state.openWaiter;
        state.openWaiter = undefined;
        waiter.resolve();
        return;
      }
      case MUX_FRAME_TYPE.OPEN_ERR: {
        const state = this.streams.get(streamId);
        if (!state || !state.openWaiter) return;
        let code = 'OPEN_REFUSED';
        let message = 'Remote refused stream open';
        try {
          const parsed = JSON.parse(payload.toString('utf8')) as { code?: unknown; message?: unknown };
          if (typeof parsed.code === 'string') code = parsed.code;
          if (typeof parsed.message === 'string') message = parsed.message;
        } catch {
          code = 'OPEN_REFUSED';
        }
        const err = new ExecutionError(code, message);
        const waiter = state.openWaiter;
        state.openWaiter = undefined;
        this.removeStream(streamId, err);
        waiter.reject(err);
        return;
      }
      case MUX_FRAME_TYPE.DATA: {
        const state = this.streams.get(streamId);
        if (!state || state.closed) return;
        if (state.remoteEnded) {
          this.enqueueControl(MUX_FRAME_TYPE.RESET, streamId, resetPayload(MUX_RESET_CODE.STREAM_CLOSED));
          this.removeStream(streamId, new ExecutionError('MUX_PROTOCOL_ERROR', 'DATA received after FIN'));
          return;
        }
        if (payload.length > state.recvCredit) {
          this.enqueueControl(MUX_FRAME_TYPE.RESET, streamId, resetPayload(MUX_RESET_CODE.CREDIT_EXCEEDED));
          this.removeStream(streamId, new ExecutionError('MUX_CREDIT_EXCEEDED', 'Peer exceeded stream receive credit'));
          return;
        }
        state.recvCredit -= payload.length;
        state.pendingRead.push(payload);
        state.pendingReadBytes += payload.length;
        this.drainStreamReads(state);
        return;
      }
      case MUX_FRAME_TYPE.FIN: {
        const state = this.streams.get(streamId);
        if (!state || state.closed) return;
        state.remoteEnded = true;
        if (state.pendingRead.length === 0) {
          state.duplex.push(null);
          this.maybeCleanupStream(state);
        }
        return;
      }
      case MUX_FRAME_TYPE.RESET: {
        const state = this.streams.get(streamId);
        if (!state || state.closed) return;
        const code = payload.length === 2 ? payload.readUInt16BE(0) : MUX_RESET_CODE.INTERNAL;
        this.removeStream(streamId, new ExecutionError('MUX_STREAM_RESET', `Stream ${streamId} reset (code ${code})`));
        return;
      }
    }
  }
}

function windowPayload(delta: number): Buffer {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt32BE(delta, 0);
  return buf;
}

function resetPayload(code: number): Buffer {
  const buf = Buffer.allocUnsafe(2);
  buf.writeUInt16BE(code, 0);
  return buf;
}

function errorPayload(code: string, message: string): Buffer {
  const raw = JSON.stringify({ code: code.slice(0, 64), message: message.slice(0, 256) });
  return Buffer.from(raw, 'utf8').subarray(0, MAX_ERROR_PAYLOAD_BYTES);
}
