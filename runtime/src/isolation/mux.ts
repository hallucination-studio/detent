import { request as httpRequest, createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { Socket } from 'node:net';

export const MUX_CHANNELS = {
  CONTROL: 0,
  SNAPSHOT: 1,
  RPC: 2,
  MODEL: 3,
  TOOL: 4,
  SESSION: 5,
  STDERR: 7,
} as const;

export type MuxChannel = typeof MUX_CHANNELS[keyof typeof MUX_CHANNELS];

export const MUX_FLAGS = {
  NONE: 0,
  SYN: 1,
  FIN: 2,
  RST: 4,
  HEAD: 8,
} as const;

export const MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const MAX_RPC_LINE_BYTES = 4 * 1024 * 1024;
const HEADER_BYTES = 14;

export interface MuxFrame {
  channel: MuxChannel;
  flags: number;
  streamId: number;
  epoch: number;
  payload: Buffer;
}

export class MuxConnection {
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private readonly handlers = new Map<number, (frame: MuxFrame) => void>();
  private readonly closeHandlers = new Set<(reason?: Error) => void>();

  constructor(readonly socket: Socket, private readonly maxFrameBytes = MAX_FRAME_BYTES) {
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', err => this.fail(err instanceof Error ? err : Error('MUX_SOCKET_ERROR')));
    socket.on('close', () => this.fail());
  }

  get isClosed() { return this.closed; }

  onChannel(channel: MuxChannel, handler: (frame: MuxFrame) => void) {
    this.handlers.set(channel, handler);
  }

  onClose(handler: (reason?: Error) => void) {
    if (this.closed) handler();
    else this.closeHandlers.add(handler);
  }

  send(channel: MuxChannel, payload: Buffer | string, options: { flags?: number; streamId?: number; epoch?: number } = {}) {
    if (this.closed) return false;
    const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
    if (body.byteLength > this.maxFrameBytes) throw Error('MUX_FRAME_TOO_LARGE');
    const header = Buffer.allocUnsafe(HEADER_BYTES);
    header.writeUInt32BE(body.byteLength, 0);
    header.writeUInt8(channel, 4);
    header.writeUInt8(options.flags ?? 0, 5);
    header.writeUInt32BE(options.streamId ?? 0, 6);
    header.writeUInt32BE(options.epoch ?? 0, 10);
    return this.socket.write(body.byteLength ? Buffer.concat([header, body]) : header);
  }

  sendControl(data: Record<string, unknown>, epoch = 0) {
    return this.send(MUX_CHANNELS.CONTROL, JSON.stringify(data), { epoch });
  }

  sendChunks(channel: MuxChannel, bytes: Uint8Array, epoch: number, streamId = 1, chunkSize = 512 * 1024) {
    if (bytes.byteLength === 0) {
      this.send(channel, Buffer.alloc(0), { flags: MUX_FLAGS.SYN | MUX_FLAGS.FIN, streamId, epoch });
      return;
    }
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      const end = Math.min(bytes.byteLength, offset + chunkSize);
      const flags = (offset === 0 ? MUX_FLAGS.SYN : 0) | (end === bytes.byteLength ? MUX_FLAGS.FIN : 0);
      this.send(channel, Buffer.from(bytes.subarray(offset, end)), { flags, streamId, epoch });
    }
  }

  destroy(reason?: Error) {
    this.fail(reason);
  }

  private onData(chunk: Buffer) {
    if (this.closed) return;
    this.buffer = this.buffer.byteLength ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.byteLength >= HEADER_BYTES) {
      const len = this.buffer.readUInt32BE(0);
      if (len > this.maxFrameBytes) {
        this.fail(Error('MUX_FRAME_LIMIT'));
        return;
      }
      if (this.buffer.byteLength < HEADER_BYTES + len) return;
      const channel = this.buffer.readUInt8(4) as MuxChannel;
      const flags = this.buffer.readUInt8(5);
      const streamId = this.buffer.readUInt32BE(6);
      const epoch = this.buffer.readUInt32BE(10);
      const payload = this.buffer.subarray(HEADER_BYTES, HEADER_BYTES + len);
      this.buffer = this.buffer.subarray(HEADER_BYTES + len);
      try {
        this.handlers.get(channel)?.({ channel, flags, streamId, epoch, payload });
      } catch (err) {
        this.fail(err instanceof Error ? err : Error('MUX_HANDLER_FAILED'));
        return;
      }
    }
  }

  private fail(reason?: Error) {
    if (this.closed) return;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    if (!this.socket.destroyed) this.socket.destroy();
    for (const fn of this.closeHandlers) {
      try { fn(reason); } catch { void 0; }
    }
    this.closeHandlers.clear();
  }
}

export class BoundedLineRelay {
  private pendingBytes = 0;

  constructor(private readonly maxLineBytes = MAX_RPC_LINE_BYTES) {}

  accept(chunk: Buffer): Buffer {
    let cursor = 0;
    for (let i = 0; i < chunk.byteLength; i++) {
      if (chunk[i] === 0x0a) {
        if (this.pendingBytes + (i - cursor) > this.maxLineBytes) throw Error('RPC_LINE_LIMIT');
        this.pendingBytes = 0;
        cursor = i + 1;
      }
    }
    this.pendingBytes += chunk.byteLength - cursor;
    if (this.pendingBytes > this.maxLineBytes) throw Error('RPC_LINE_LIMIT');
    return chunk;
  }
}

interface HttpSynMeta {
  method: string;
  path: string;
  headers: Record<string, string>;
}

interface HttpHeadMeta {
  status: number;
  headers: Record<string, string>;
}

function sanitizeHeaders(raw: IncomingHttpHeaders): Record<string, string> {
  const clean: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    const key = k.toLowerCase();
    if (['host', 'connection', 'transfer-encoding', 'keep-alive', 'upgrade'].includes(key)) continue;
    if (typeof v === 'string' && !/[\r\n\0]/.test(v)) clean[key] = v;
    else if (Array.isArray(v) && v.every(item => !/[\r\n\0]/.test(item))) clean[key] = v.join(', ');
  }
  return clean;
}

// Worker side: expose a 127.0.0.1 loopback HTTP server whose requests tunnel over one fixed MuxChannel.
export async function createWorkerHttpTunnel(mux: MuxConnection, channel: MuxChannel, getEpoch: () => number) {
  let nextStreamId = 1;
  const active = new Map<number, {
    onHead: (meta: HttpHeadMeta) => void;
    onBody: (chunk: Buffer) => void;
    onEnd: () => void;
    onAbort: () => void;
  }>();

  mux.onChannel(channel, frame => {
    if (frame.epoch !== getEpoch()) return;
    const entry = active.get(frame.streamId);
    if (!entry) return;
    if (frame.flags & MUX_FLAGS.RST) {
      active.delete(frame.streamId);
      entry.onAbort();
      return;
    }
    if (frame.flags & MUX_FLAGS.HEAD) {
      const meta = JSON.parse(frame.payload.toString('utf8')) as HttpHeadMeta;
      entry.onHead(meta);
    } else if (frame.payload.byteLength > 0) {
      entry.onBody(frame.payload);
    }
    if (frame.flags & MUX_FLAGS.FIN) {
      active.delete(frame.streamId);
      entry.onEnd();
    }
  });

  mux.onClose(() => {
    for (const entry of active.values()) entry.onAbort();
    active.clear();
  });

  const server: Server = createServer((req, res) => {
    const epoch = getEpoch();
    if (!epoch || mux.isClosed) {
      res.writeHead(502).end();
      return;
    }
    const streamId = nextStreamId = (nextStreamId % 0x7fffffff) + 1;
    let headersSent = false;
    active.set(streamId, {
      onHead(meta) {
        if (headersSent || res.destroyed) return;
        headersSent = true;
        res.writeHead(meta.status, meta.headers);
      },
      onBody(chunk) {
        if (!res.destroyed) res.write(chunk);
      },
      onEnd() {
        if (!res.destroyed) {
          if (!headersSent) res.writeHead(204);
          res.end();
        }
      },
      onAbort() {
        if (!headersSent && !res.destroyed) res.writeHead(502).end();
        else if (!res.destroyed) res.destroy();
      },
    });

    const syn: HttpSynMeta = {
      method: req.method ?? 'GET',
      path: req.url ?? '/',
      headers: sanitizeHeaders(req.headers),
    };
    mux.send(channel, JSON.stringify(syn), { flags: MUX_FLAGS.SYN, streamId, epoch });

    req.on('data', (chunk: Buffer) => {
      for (let off = 0; off < chunk.byteLength; off += 512 * 1024) {
        mux.send(channel, chunk.subarray(off, Math.min(chunk.byteLength, off + 512 * 1024)), { streamId, epoch });
      }
    });
    req.on('end', () => {
      mux.send(channel, Buffer.alloc(0), { flags: MUX_FLAGS.FIN, streamId, epoch });
    });
    req.on('error', () => {
      active.delete(streamId);
      mux.send(channel, Buffer.alloc(0), { flags: MUX_FLAGS.RST, streamId, epoch });
    });
    res.on('close', () => {
      if (active.delete(streamId)) {
        mux.send(channel, Buffer.alloc(0), { flags: MUX_FLAGS.RST, streamId, epoch });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('TUNNEL_BIND_FAILED');
  return {
    port: addr.port,
    url: 'http://127.0.0.1:' + addr.port,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

// Host side: bind one MuxChannel strictly to one pre-authorized loopback endpoint (127.0.0.1:<port>).
export function attachHostHttpTarget(
  mux: MuxConnection,
  channel: MuxChannel,
  getTarget: () => { epoch: number; port: number } | undefined,
) {
  const inflight = new Map<number, ReturnType<typeof httpRequest>>();
  mux.onClose(() => {
    for (const req of inflight.values()) req.destroy();
    inflight.clear();
  });

  mux.onChannel(channel, frame => {
    const target = getTarget();
    if (!target || frame.epoch !== target.epoch) {
      mux.send(channel, Buffer.alloc(0), { flags: MUX_FLAGS.RST, streamId: frame.streamId, epoch: frame.epoch });
      return;
    }
    if (frame.flags & MUX_FLAGS.RST) {
      const existing = inflight.get(frame.streamId);
      inflight.delete(frame.streamId);
      existing?.destroy();
      return;
    }
    if (frame.flags & MUX_FLAGS.SYN) {
      if (inflight.size >= 32 || inflight.has(frame.streamId)) {
        mux.send(channel, Buffer.alloc(0), { flags: MUX_FLAGS.RST, streamId: frame.streamId, epoch: target.epoch });
        return;
      }
      let meta: HttpSynMeta;
      try { meta = JSON.parse(frame.payload.toString('utf8')) as HttpSynMeta; }
      catch {
        mux.send(channel, Buffer.alloc(0), { flags: MUX_FLAGS.RST, streamId: frame.streamId, epoch: target.epoch });
        return;
      }
      if (!meta.path?.startsWith('/') || /[\r\n\0]/.test(meta.path) || !/^[A-Z]{3,10}$/.test(meta.method)) {
        mux.send(channel, Buffer.alloc(0), { flags: MUX_FLAGS.RST, streamId: frame.streamId, epoch: target.epoch });
        return;
      }
      const upstream = httpRequest({
        host: '127.0.0.1',
        port: target.port,
        method: meta.method,
        path: meta.path,
        headers: { ...meta.headers, host: '127.0.0.1:' + target.port },
      }, res => {
        const head: HttpHeadMeta = { status: res.statusCode ?? 502, headers: sanitizeHeaders(res.headers) };
        mux.send(channel, JSON.stringify(head), { flags: MUX_FLAGS.HEAD, streamId: frame.streamId, epoch: target.epoch });
        res.on('data', (chunk: Buffer) => {
          for (let off = 0; off < chunk.byteLength; off += 512 * 1024) {
            mux.send(channel, chunk.subarray(off, Math.min(chunk.byteLength, off + 512 * 1024)),
              { streamId: frame.streamId, epoch: target.epoch });
          }
        });
        res.on('end', () => {
          inflight.delete(frame.streamId);
          mux.send(channel, Buffer.alloc(0), { flags: MUX_FLAGS.FIN, streamId: frame.streamId, epoch: target.epoch });
        });
        res.on('error', () => {
          inflight.delete(frame.streamId);
          mux.send(channel, Buffer.alloc(0), { flags: MUX_FLAGS.RST, streamId: frame.streamId, epoch: target.epoch });
        });
      });
      upstream.on('error', () => {
        inflight.delete(frame.streamId);
        mux.send(channel, Buffer.alloc(0), { flags: MUX_FLAGS.RST, streamId: frame.streamId, epoch: target.epoch });
      });
      inflight.set(frame.streamId, upstream);
      if (frame.flags & MUX_FLAGS.FIN) upstream.end();
      return;
    }
    const upstream = inflight.get(frame.streamId);
    if (!upstream) return;
    if (frame.payload.byteLength > 0) upstream.write(frame.payload);
    if (frame.flags & MUX_FLAGS.FIN) upstream.end();
  });
}
