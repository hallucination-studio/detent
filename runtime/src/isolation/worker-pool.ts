import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { createServer as createTlsServer, type TlsOptions } from 'node:tls';
import { packWorkerSnapshot, unpackHistoryCheckpoint } from './bundle.js';
import { attachHostHttpTarget, BoundedLineRelay, MAX_FRAME_BYTES, MAX_RPC_LINE_BYTES, MUX_CHANNELS, MUX_FLAGS, MuxConnection } from './mux.js';
import { endpoints, labEnvironment, type IsolationDriver, type IsolationLaunch, type IsolationSpec } from './types.js';

export type WorkerLifecycleState =
  | 'AUTHENTICATING'
  | 'IDLE'
  | 'RESERVED'
  | 'BOUND'
  | 'RUNNING'
  | 'CHECKPOINTED'
  | 'EXITED';

export interface WorkerPoolBrokerOptions {
  secret: string;
  host?: string;
  port?: number;
  tls?: TlsOptions;
  acquireTimeoutMs?: number;
  bindTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  maxFrameBytes?: number;
  maxRpcLineBytes?: number;
}

interface ConnectedWorker {
  readonly connectionId: string;
  bootId?: string;
  nonce: string;
  state: WorkerLifecycleState;
  readonly mux: MuxConnection;
  epoch: number;
  leaseId?: string;
  modelTarget?: { epoch: number; port: number };
  toolTarget?: { epoch: number; port: number };
  onBoundAck?: () => void;
  onReady?: () => void;
  onDrained?: () => void;
  readonly contextAcks: Map<number, () => void>;
  readonly historyWaiters: Map<number, { resolve: (bytes: Buffer) => void; reject: (err: Error) => void }>;
  finalHistory?: Buffer;
  bridgeSocket?: Socket;
  lineGuard?: BoundedLineRelay;
  heartbeat?: NodeJS.Timeout;
}

interface PendingTicket {
  readonly ticket: string;
  readonly leaseId: string;
  readonly spec: IsolationSpec;
  consumed: boolean;
  revoked: boolean;
  worker?: ConnectedWorker;
  requestSeq: number;
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || !/^[a-f0-9]+$/i.test(a)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function computeWorkerAuthMac(secret: string, nonce: string, bootId: string): string {
  return createHmac('sha256', secret).update('detent-worker-v1\n' + nonce + '\n' + bootId).digest('hex');
}

export class WorkerPoolBroker {
  private readonly secret: string;
  private readonly acquireTimeoutMs: number;
  private readonly bindTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly maxFrameBytes: number;
  private readonly maxRpcLineBytes: number;
  private readonly ipcDir: string;
  readonly ipcSocketPath: string;
  private readonly ipcServer: Server;
  private readonly workerServer: Server;
  private readonly workers = new Map<string, ConnectedWorker>();
  private readonly idleQueue: ConnectedWorker[] = [];
  private readonly waiters: { resolve: (w: ConnectedWorker) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }[] = [];
  private readonly seenBootIds = new Set<string>();
  private readonly tickets = new Map<string, PendingTicket>();
  private epochSeq = 0;
  private closed = false;
  port = 0;

  private constructor(options: WorkerPoolBrokerOptions, ipcDir: string, ipcServer: Server, workerServer: Server) {
    if (!options.secret || options.secret.length < 32) throw Error('INVALID_WORKER_SECRET');
    this.secret = options.secret;
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? 30_000;
    this.bindTimeoutMs = options.bindTimeoutMs ?? 15_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
    this.maxRpcLineBytes = options.maxRpcLineBytes ?? MAX_RPC_LINE_BYTES;
    this.ipcDir = ipcDir;
    this.ipcSocketPath = join(ipcDir, 'broker.sock');
    this.ipcServer = ipcServer;
    this.workerServer = workerServer;
  }

  static async start(options: WorkerPoolBrokerOptions): Promise<WorkerPoolBroker> {
    if (!options.secret || options.secret.length < 32) throw Error('INVALID_WORKER_SECRET');
    const ipcDir = realpathSync(mkdtempSync(join(tmpdir(), 'detent-broker-')));
    let broker!: WorkerPoolBroker;
    const ipcServer = createServer(socket => broker.handleBridgeConnection(socket));
    const onWorkerSocket = (socket: Socket) => broker.handleWorkerConnection(socket);
    const workerServer = options.tls ? createTlsServer(options.tls, onWorkerSocket) : createServer(onWorkerSocket);
    broker = new WorkerPoolBroker(options, ipcDir, ipcServer, workerServer);
    try {
      await new Promise<void>((resolve, reject) => {
        ipcServer.once('error', reject);
        ipcServer.listen(broker.ipcSocketPath, () => resolve());
      });
      await new Promise<void>((resolve, reject) => {
        workerServer.once('error', reject);
        workerServer.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => resolve());
      });
      const addr = workerServer.address();
      if (!addr || typeof addr === 'string') throw Error('BROKER_BIND_FAILED');
      broker.port = addr.port;
      return broker;
    } catch (err) {
      await broker.close();
      throw err;
    }
  }

  idleCount() {
    return this.idleQueue.filter(w => w.state === 'IDLE' && !w.mux.isClosed).length;
  }

  issueTicket(spec: IsolationSpec): PendingTicket {
    if (this.closed) throw Error('BROKER_CLOSED');
    endpoints(spec);
    const ticket = randomBytes(32).toString('hex');
    const record: PendingTicket = {
      ticket,
      leaseId: randomUUID(),
      spec,
      consumed: false,
      revoked: false,
      requestSeq: 1,
    };
    this.tickets.set(ticket, record);
    return record;
  }

  revokeTicket(ticket: string) {
    const record = this.tickets.get(ticket);
    if (!record) return;
    record.revoked = true;
    this.tickets.delete(ticket);
    if (record.worker) this.evictWorker(record.worker);
  }

  async syncTicketContext(ticket: string, content: string) {
    const record = this.tickets.get(ticket);
    const worker = record?.worker;
    if (!record || record.revoked || !worker || worker.state !== 'RUNNING' || worker.mux.isClosed) return;
    const requestId = ++record.requestSeq;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        worker.contextAcks.delete(requestId);
        reject(Error('WORKER_CONTEXT_SYNC_TIMEOUT'));
      }, 5000).unref();
      worker.contextAcks.set(requestId, () => {
        clearTimeout(timer);
        resolve();
      });
      worker.mux.sendControl({ type: 'CONTEXT_SYNC', requestId, content }, worker.epoch);
    });
  }

  async syncTicketHistory(ticket: string) {
    const record = this.tickets.get(ticket);
    const worker = record?.worker;
    const historyDir = record?.spec.memory?.history;
    if (!record || record.revoked || !historyDir || !worker || worker.state !== 'RUNNING' || worker.mux.isClosed) return;
    const requestId = ++record.requestSeq;
    const archive = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        worker.historyWaiters.delete(requestId);
        reject(Error('WORKER_HISTORY_SYNC_TIMEOUT'));
      }, 10_000).unref();
      worker.historyWaiters.set(requestId, {
        resolve(bytes) { clearTimeout(timer); resolve(bytes); },
        reject(err) { clearTimeout(timer); reject(err); },
      });
      worker.mux.sendControl({ type: 'HISTORY_SYNC', requestId }, worker.epoch);
    });
    if (archive.byteLength > 0) unpackHistoryCheckpoint(archive, historyDir);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(Error('BROKER_CLOSED'));
    }
    for (const worker of [...this.workers.values()]) this.evictWorker(worker);
    this.tickets.clear();
    await Promise.all([
      new Promise<void>(resolve => this.workerServer.close(() => resolve())),
      new Promise<void>(resolve => this.ipcServer.close(() => resolve())),
    ]);
    rmSync(this.ipcDir, { recursive: true, force: true });
  }

  // Strictly monotonic transition: once out of IDLE, a worker NEVER returns to IDLE.
  private evictWorker(worker: ConnectedWorker) {
    if (worker.heartbeat) {
      clearInterval(worker.heartbeat);
      worker.heartbeat = undefined;
    }
    const idx = this.idleQueue.indexOf(worker);
    if (idx >= 0) this.idleQueue.splice(idx, 1);
    this.workers.delete(worker.connectionId);
    for (const waiter of worker.historyWaiters.values()) waiter.reject(Error('WORKER_CLOSED'));
    worker.historyWaiters.clear();
    worker.contextAcks.clear();
    if (worker.state !== 'EXITED') {
      worker.state = 'EXITED';
      if (!worker.mux.isClosed) {
        try { worker.mux.sendControl({ type: 'EXIT' }, worker.epoch); } catch { void 0; }
      }
    }
    if (worker.bridgeSocket && !worker.bridgeSocket.destroyed) worker.bridgeSocket.destroy();
    worker.mux.destroy();
  }

  private enqueueIdle(worker: ConnectedWorker) {
    if (this.closed || worker.state !== 'IDLE' || worker.mux.isClosed) {
      this.evictWorker(worker);
      return;
    }
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      clearTimeout(waiter.timer);
      worker.state = 'RESERVED';
      worker.epoch = ++this.epochSeq;
      waiter.resolve(worker);
      return;
    }
    this.idleQueue.push(worker);
  }

  private claimIdleWorker(): Promise<ConnectedWorker> {
    if (this.closed) return Promise.reject(Error('BROKER_CLOSED'));
    while (this.idleQueue.length > 0) {
      const candidate = this.idleQueue.shift()!;
      if (candidate.state === 'IDLE' && !candidate.mux.isClosed) {
        candidate.state = 'RESERVED';
        candidate.epoch = ++this.epochSeq;
        return Promise.resolve(candidate);
      }
      this.evictWorker(candidate);
    }
    return new Promise<ConnectedWorker>((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const at = this.waiters.indexOf(entry);
          if (at >= 0) this.waiters.splice(at, 1);
          reject(Error('NO_IDLE_WORKER'));
        }, this.acquireTimeoutMs).unref(),
      };
      this.waiters.push(entry);
    });
  }

  private handleWorkerConnection(socket: Socket) {
    if (this.closed) {
      socket.destroy();
      return;
    }
    const mux = new MuxConnection(socket, this.maxFrameBytes);
    const worker: ConnectedWorker = {
      connectionId: randomUUID(),
      nonce: randomBytes(32).toString('hex'),
      state: 'AUTHENTICATING',
      mux,
      epoch: 0,
      contextAcks: new Map(),
      historyWaiters: new Map(),
    };
    this.workers.set(worker.connectionId, worker);

    const authTimeout = setTimeout(() => {
      if (worker.state === 'AUTHENTICATING') this.evictWorker(worker);
    }, 5000).unref();

    attachHostHttpTarget(mux, MUX_CHANNELS.MODEL, () => worker.state === 'RUNNING' ? worker.modelTarget : undefined);
    attachHostHttpTarget(mux, MUX_CHANNELS.TOOL, () => worker.state === 'RUNNING' ? worker.toolTarget : undefined);

    const sessionStreams = new Map<number, Buffer[]>();
    mux.onChannel(MUX_CHANNELS.SESSION, frame => {
      if (frame.epoch !== worker.epoch || (worker.state !== 'RUNNING' && worker.state !== 'BOUND')) return;
      if (frame.flags & MUX_FLAGS.SYN) sessionStreams.set(frame.streamId, []);
      const list = sessionStreams.get(frame.streamId);
      if (!list) return;
      if (frame.payload.byteLength > 0) list.push(Buffer.from(frame.payload));
      const total = list.reduce((n, b) => n + b.byteLength, 0);
      if (total > 68 * 1024 * 1024) {
        this.evictWorker(worker);
        return;
      }
      if (frame.flags & MUX_FLAGS.FIN) {
        sessionStreams.delete(frame.streamId);
        const merged = Buffer.concat(list);
        if (frame.streamId === 0) worker.finalHistory = merged;
        else worker.historyWaiters.get(frame.streamId)?.resolve(merged);
        worker.historyWaiters.delete(frame.streamId);
      }
    });

    mux.onChannel(MUX_CHANNELS.RPC, frame => {
      if (frame.epoch !== worker.epoch || worker.state !== 'RUNNING' || !worker.bridgeSocket) return;
      try {
        if (frame.payload.byteLength > 0) {
          const checked = worker.lineGuard!.accept(frame.payload);
          worker.bridgeSocket.write(checked);
        }
      } catch {
        this.evictWorker(worker);
      }
    });

    mux.onChannel(MUX_CHANNELS.STDERR, frame => {
      if (frame.epoch !== worker.epoch) return;
      // Diagnostic stderr never mixes into RPC stdout.
    });

    mux.onChannel(MUX_CHANNELS.CONTROL, frame => {
      let ctrl: Record<string, unknown>;
      try { ctrl = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>; }
      catch { this.evictWorker(worker); return; }
      const kind = String(ctrl.type ?? '');
      if (worker.state === 'AUTHENTICATING') {
        if (kind === 'HELLO') {
          const bootId = String(ctrl.bootId ?? '');
          if (!/^[a-f0-9-]{16,128}$/i.test(bootId) || this.seenBootIds.has(bootId)) {
            this.evictWorker(worker);
            return;
          }
          worker.bootId = bootId;
          mux.sendControl({ type: 'CHALLENGE', nonce: worker.nonce });
          return;
        }
        if (kind === 'AUTH') {
          const bootId = String(ctrl.bootId ?? '');
          const mac = String(ctrl.mac ?? '');
          if (!worker.bootId || bootId !== worker.bootId || this.seenBootIds.has(bootId) ||
              !safeEqualHex(mac, computeWorkerAuthMac(this.secret, worker.nonce, bootId))) {
            this.evictWorker(worker);
            return;
          }
          clearTimeout(authTimeout);
          this.seenBootIds.add(bootId);
          if (this.seenBootIds.size > 16384) this.seenBootIds.delete(this.seenBootIds.values().next().value!);
          worker.state = 'IDLE';
          worker.heartbeat = setInterval(() => {
            if (!mux.isClosed) mux.sendControl({ type: 'PING' }, worker.epoch);
          }, this.heartbeatIntervalMs).unref();
          mux.sendControl({ type: 'REGISTERED' });
          this.enqueueIdle(worker);
          return;
        }
        this.evictWorker(worker);
        return;
      }
      if (kind === 'PONG') return;
      if (frame.epoch !== worker.epoch) {
        this.evictWorker(worker);
        return;
      }
      if (kind === 'BIND_ACK' && worker.state === 'RESERVED') {
        worker.onBoundAck?.();
        return;
      }
      if (kind === 'READY' && worker.state === 'BOUND') {
        worker.onReady?.();
        return;
      }
      if (kind === 'CONTEXT_ACK' && typeof ctrl.requestId === 'number') {
        const ack = worker.contextAcks.get(ctrl.requestId);
        worker.contextAcks.delete(ctrl.requestId);
        ack?.();
        return;
      }
      if (kind === 'DRAINED') {
        worker.onDrained?.();
        return;
      }
    });

    mux.onClose(() => {
      clearTimeout(authTimeout);
      this.evictWorker(worker);
    });
  }

  private handleBridgeConnection(bridge: Socket) {
    let headerBuf = Buffer.alloc(0);
    let initialized = false;
    const fail = () => { if (!bridge.destroyed) bridge.destroy(); };
    const initTimer = setTimeout(fail, 5000).unref();

    const onReadable = () => {
      if (initialized) return;
      const chunk = bridge.read() as Buffer | null;
      if (!chunk) return;
      headerBuf = Buffer.concat([headerBuf, chunk]);
      if (headerBuf.byteLength > 65536) { fail(); return; }
      const nl = headerBuf.indexOf(0x0a);
      if (nl < 0) return;
      initialized = true;
      clearTimeout(initTimer);
      bridge.off('readable', onReadable);
      const headLine = headerBuf.subarray(0, nl).toString('utf8');
      const remainder = headerBuf.subarray(nl + 1);
      headerBuf = Buffer.alloc(0);
      void this.activateBridge(bridge, headLine, remainder).catch(fail);
    };
    bridge.on('readable', onReadable);
    bridge.on('error', fail);
  }

  private async activateBridge(bridge: Socket, headLine: string, initialStdin: Buffer) {
    const req = JSON.parse(headLine) as { ticket?: string; env?: Record<string, string | undefined> };
    const record = req.ticket ? this.tickets.get(req.ticket) : undefined;
    if (!record || record.consumed || record.revoked) throw Error('INVALID_LEASE_TICKET');
    record.consumed = true;

    const worker = await this.claimIdleWorker();
    if (record.revoked || bridge.destroyed) {
      this.evictWorker(worker);
      throw Error('LEASE_CANCELLED');
    }
    record.worker = worker;

    try {
      const { spec } = record;
      const allowedPorts = new Set(endpoints(spec).map(e => e.port));
      const env = req.env ?? {};
      const parseLocalPort = (raw?: string) => {
        if (!raw) return undefined;
        const u = new URL(raw);
        const port = Number(u.port);
        if (!['127.0.0.1', 'localhost'].includes(u.hostname) || !allowedPorts.has(port))
          throw Error('UNAUTHORIZED_WORKER_ENDPOINT');
        return port;
      };
      const modelPort = parseLocalPort(env.DETENT_MODEL_PROXY_URL);
      const toolPort = parseLocalPort(env.DETENT_OBSERVE_URL);
      if (modelPort) worker.modelTarget = { epoch: worker.epoch, port: modelPort };
      if (toolPort) worker.toolTarget = { epoch: worker.epoch, port: toolPort };

      // A repository alias must never be treated as the profile's plugins or skills.
      const inputs = spec.readonlyPaths.filter(p => !p.startsWith(spec.workspace + sep) &&
        !p.startsWith(join(spec.workspace, '..', 'repos') + sep));
      const reposDir = inputs.find(p => basename(p) === 'repos' && existsSync(p));
      const roomSkills = inputs.find(p => basename(p) === 'skills' && existsSync(p));
      const pluginsDir = inputs.find(p => basename(p) === 'plugins' && existsSync(p));
      const profileCandidate = join(spec.sessionHome, 'profiles', 'colleague');
      const profileDir = existsSync(join(profileCandidate, 'package.json')) ? profileCandidate : undefined;
      const readonlySubdirs = spec.readonlyPaths
        .filter(p => p.startsWith(spec.workspace + sep))
        .map(p => p.slice(spec.workspace.length + 1).split(sep)[0])
        .filter(Boolean);

      const snapshot = packWorkerSnapshot({
        workspace: spec.workspace,
        reposDir,
        roomSkills,
        sharedSkills: spec.skillsDir,
        history: spec.memory?.history,
        pluginsDir,
        profileDir,
        contextFile: spec.instructions,
      });

      const forwardedEnv: Record<string, string> = Object.create(null);
      for (const key of ['LANG', 'DSH_TELEMETRY_DISABLED', 'DETENT_MODEL_SESSION_TOKEN', 'DETENT_MODEL_PROVIDER',
        'DETENT_MODEL_NAME', 'DETENT_OBSERVE_TOKEN'] as const) {
        if (typeof env[key] === 'string') forwardedEnv[key] = env[key]!;
      }

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('WORKER_BIND_TIMEOUT')), this.bindTimeoutMs).unref();
        worker.onBoundAck = () => {
          clearTimeout(timer);
          worker.onBoundAck = undefined;
          worker.state = 'BOUND';
          resolve();
        };
        worker.mux.sendControl({
          type: 'BIND',
          leaseId: record.leaseId,
          epoch: worker.epoch,
          hostWorkspace: spec.workspace,
          hostOrigin: spec.memory?.origin,
          hasMemory: !!spec.memory,
          hasRepos: !!reposDir,
          sessionKey: spec.memory ? createHash('sha256').update(spec.memory.history).digest('hex').slice(0, 16) : undefined,
          hasSharedSkills: !!spec.skillsDir,
          hasModelProxy: !!modelPort,
          hasObserveProxy: !!toolPort,
          roomStorageName: env.DETENT_ROOM_STORAGE ? basename(env.DETENT_ROOM_STORAGE) : undefined,
          readonlySubdirs,
          env: forwardedEnv,
        }, worker.epoch);
      });

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('WORKER_READY_TIMEOUT')), this.bindTimeoutMs).unref();
        worker.onReady = () => {
          clearTimeout(timer);
          worker.onReady = undefined;
          resolve();
        };
        worker.mux.sendChunks(MUX_CHANNELS.SNAPSHOT, snapshot, worker.epoch);
      });

      worker.lineGuard = new BoundedLineRelay(this.maxRpcLineBytes);
      worker.bridgeSocket = bridge;
      worker.state = 'RUNNING';

      if (initialStdin.byteLength > 0) {
        worker.mux.send(MUX_CHANNELS.RPC, initialStdin, { epoch: worker.epoch });
      }
      bridge.on('data', (chunk: Buffer) => {
        if (worker.state !== 'RUNNING') return;
        for (let off = 0; off < chunk.byteLength; off += 512 * 1024) {
          worker.mux.send(MUX_CHANNELS.RPC, chunk.subarray(off, Math.min(chunk.byteLength, off + 512 * 1024)),
            { epoch: worker.epoch });
        }
      });

      let draining = false;
      const finishSession = async () => {
        if (draining) return;
        draining = true;
        try {
          if (!worker.mux.isClosed && worker.state === 'RUNNING') {
            const drained = new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => reject(Error('WORKER_DRAIN_TIMEOUT')), 8000).unref();
              worker.onDrained = () => {
                clearTimeout(timer);
                worker.onDrained = undefined;
                resolve();
              };
            });
            worker.mux.send(MUX_CHANNELS.RPC, Buffer.alloc(0), { flags: MUX_FLAGS.FIN, epoch: worker.epoch });
            await drained;
            if (spec.memory?.history && worker.finalHistory && worker.finalHistory.byteLength > 0) {
              unpackHistoryCheckpoint(worker.finalHistory, spec.memory.history);
            }
            worker.state = 'CHECKPOINTED';
          }
        } catch { void 0; }
        finally {
          if (!bridge.destroyed) bridge.end();
          this.evictWorker(worker);
        }
      };

      bridge.once('end', () => { void finishSession(); });
      bridge.once('close', () => { if (!draining) this.evictWorker(worker); });
    } catch (err) {
      this.evictWorker(worker);
      throw err;
    }
  }
}

export class WorkerPoolIsolationDriver implements IsolationDriver {
  readonly platform = 'worker-pool' as const;

  constructor(private readonly broker: WorkerPoolBroker) {}

  prepareLaunch(spec: IsolationSpec): IsolationLaunch {
    endpoints(spec);
    const record = this.broker.issueTicket(spec);
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'detent-wlaunch-')));
    const cleanup = () => {
      this.broker.revokeTicket(record.ticket);
      rmSync(dir, { recursive: true, force: true });
    };
    try {
      const dshBin = join(dir, 'worker-bridge.mjs');
      const allowedKeys = JSON.stringify(labEnvironment);
      writeFileSync(dshBin, [
        "import { connect } from 'node:net';",
        'const allowed = new Set(' + allowedKeys + ');',
        'const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => allowed.has(k) && typeof v === "string"));',
        'const sock = connect(' + JSON.stringify(this.broker.ipcSocketPath) + ', () => {',
        '  sock.write(JSON.stringify({ ticket: ' + JSON.stringify(record.ticket) + ', env }) + "\\n");',
        '  process.stdin.pipe(sock, { end: true });',
        '});',
        'let received = false;',
        'sock.on("data", chunk => { received = true; process.stdout.write(chunk); });',
        'sock.on("end", () => process.exit(received ? 0 : 1));',
        'sock.on("close", hadError => process.exit(hadError || !received ? 1 : 0));',
        'sock.on("error", () => process.exit(1));',
        'process.on("SIGTERM", () => { sock.end(); });',
      ].join('\n'), { mode: 0o400 });

      return {
        dshBin,
        extraPatches: [],
        syncContext: content => this.broker.syncTicketContext(record.ticket, content),
        syncHistory: () => this.broker.syncTicketHistory(record.ticket),
        describe: () => 'worker-pool',
        cleanup,
      };
    } catch (err) {
      cleanup();
      throw err;
    }
  }
}
