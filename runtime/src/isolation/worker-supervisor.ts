import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect as connectTcp, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { connect as connectTls } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { packHistoryCheckpoint, unlockTree, unpackWorkerSnapshot } from './bundle.js';
import { createWorkerHttpTunnel, MAX_FRAME_BYTES, MUX_CHANNELS, MUX_FLAGS, MuxConnection } from './mux.js';
import { computeWorkerAuthMac } from './worker-pool.js';

export interface WorkerSupervisorOptions {
  brokerUrl: string;
  secret: string;
  bootId?: string;
  tlsCa?: string;
  connectRetries?: number;
  maxFrameBytes?: number;
  exitProcess?: boolean;
}

interface BindPayload {
  leaseId: string;
  epoch: number;
  hostWorkspace: string;
  hostOrigin?: string;
  hasMemory: boolean;
  hasRepos?: boolean;
  sessionKey?: string;
  hasSharedSkills: boolean;
  hasModelProxy: boolean;
  hasObserveProxy: boolean;
  roomStorageName?: string;
  readonlySubdirs?: string[];
  env?: Record<string, string>;
}

const requireFromHere = createRequire(import.meta.url);

// DSH persists the real path of the checkout. Claim a fresh directory atomically,
// never follow or reclaim an existing session path, even if it looks stale.
function createWorkerWorkspace(workerRoot: string, sessionKey?: string, hasRepos = false) {
  if (sessionKey && /^[a-f0-9]{16}$/.test(sessionKey)) {
    const parent = join(dirname(workerRoot), 'detent-session-' + sessionKey);
    try {
      mkdirSync(parent, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return createWorkerWorkspace(workerRoot, undefined, hasRepos);
    }
    const owned = lstatSync(parent);
    const cleanup = () => {
      const current = lstatSync(parent, { throwIfNoEntry: false });
      if (current?.ino !== owned.ino || current.dev !== owned.dev) return;
      unlockTree(parent);
      rmSync(parent, { recursive: true, force: true });
    };
    try {
      const workspace = join(parent, 'workspace');
      mkdirSync(workspace, { mode: 0o700 });
      const reposDir = hasRepos ? join(parent, 'repos') : undefined;
      if (reposDir) mkdirSync(reposDir, { mode: 0o700 });
      return { workspace, reposDir, lockParent: parent, cleanup };
    } catch (error) { cleanup(); throw error; }
  }
  const workspace = join(workerRoot, 'workspace');
  mkdirSync(workspace, { mode: 0o700 });
  const reposDir = hasRepos ? join(workerRoot, 'repos') : undefined;
  if (reposDir) mkdirSync(reposDir, { mode: 0o700 });
  return { workspace, reposDir, lockParent: undefined, cleanup: undefined };
}

function resolveStockDsh() {
  const sdkPkg = requireFromHere.resolve('@deepseek-ai/dsh-sdk-client/package.json');
  const fromSdk = createRequire(sdkPkg);
  const dshPkg = fromSdk.resolve('@deepseek-ai/dsh/package.json');
  const dshMeta = fromSdk(dshPkg) as { version: string; bin: { dsh: string } | string };
  const relBin = typeof dshMeta.bin === 'string' ? dshMeta.bin : dshMeta.bin.dsh;
  return {
    dshBin: join(dirname(dshPkg), relBin),
    modulesDir: dirname(dirname(dirname(sdkPkg))),
    bashLocalModule: createRequire(dshPkg).resolve('@deepseek-ai/dsh-bash-local'),
  };
}

async function openBrokerSocket(brokerUrl: string, retries: number, tlsCa?: string): Promise<Socket> {
  const parsed = new URL(brokerUrl);
  const port = Number(parsed.port);
  if (!['tcp:', 'tls:'].includes(parsed.protocol) || !parsed.hostname || !Number.isInteger(port) || port < 1 || port > 65535)
    throw Error('INVALID_BROKER_URL');
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await new Promise<Socket>((resolveSocket, reject) => {
        const sock = parsed.protocol === 'tls:'
          ? connectTls({ host: parsed.hostname, port, servername: parsed.hostname, ...(tlsCa ? { ca: tlsCa } : {}) },
            () => resolveSocket(sock))
          : connectTcp({ host: parsed.hostname, port }, () => resolveSocket(sock));
        sock.once('error', reject);
      });
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await delay(300);
    }
  }
  throw lastErr instanceof Error ? lastErr : Error('BROKER_UNREACHABLE');
}

export async function runWorkerSupervisor(options: WorkerSupervisorOptions): Promise<{ bootId: string }> {
  const bootId = options.bootId ?? randomUUID();
  let secret: string | undefined = options.secret;
  if (!secret || secret.length < 32) throw Error('INVALID_WORKER_SECRET');

  const socket = await openBrokerSocket(options.brokerUrl, options.connectRetries ?? 20, options.tlsCa);
  const mux = new MuxConnection(socket, options.maxFrameBytes ?? MAX_FRAME_BYTES);

  let registered = false;
  let bound = false;
  let activeEpoch = 0;
  let bindSpec: BindPayload | undefined;
  let workerRoot: string | undefined;
  let historyDir: string | undefined;
  let contextFile: string | undefined;
  let child: ChildProcessWithoutNullStreams | undefined;
  const cleanupTasks: (() => Promise<void> | void)[] = [];
  let finished = false;
  let resolveDone!: () => void;
  let rejectDone!: (err: Error) => void;
  const done = new Promise<void>((res, rej) => { resolveDone = res; rejectDone = rej; });

  const shutdownAndExit = async (err?: Error) => {
    if (finished) return;
    finished = true;
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { void 0; }
    }
    for (const fn of cleanupTasks.splice(0).reverse()) {
      try { await fn(); } catch { void 0; }
    }
    if (workerRoot) {
      try {
        unlockTree(workerRoot);
        rmSync(workerRoot, { recursive: true, force: true });
      } catch { void 0; }
    }
    mux.destroy();
    if (err) rejectDone(err);
    else resolveDone();
    if (options.exitProcess !== false) {
      process.exit(err ? 1 : 0);
    }
  };

  let snapshotChunks: Buffer[] = [];
  mux.onChannel(MUX_CHANNELS.SNAPSHOT, frame => {
    if (!bound || !bindSpec || frame.epoch !== activeEpoch || child) {
      void shutdownAndExit(Error('UNEXPECTED_SNAPSHOT_FRAME'));
      return;
    }
    if (frame.flags & MUX_FLAGS.SYN) snapshotChunks = [];
    if (frame.payload.byteLength > 0) snapshotChunks.push(Buffer.from(frame.payload));
    const total = snapshotChunks.reduce((n, b) => n + b.byteLength, 0);
    if (total > 68 * 1024 * 1024) {
      void shutdownAndExit(Error('SNAPSHOT_SIZE_LIMIT'));
      return;
    }
    if (frame.flags & MUX_FLAGS.FIN) {
      const merged = Buffer.concat(snapshotChunks);
      snapshotChunks = [];
      void launchBoundDsh(merged).catch(err => shutdownAndExit(err instanceof Error ? err : Error('DSH_LAUNCH_FAILED')));
    }
  });

  const wdRequestIds = new Set<string | number>();
  let inboundRest = '';
  let outboundRest = '';

  function rewriteInboundChunk(raw: string): string {
    if (!bindSpec) return raw;
    const combined = inboundRest + raw;
    const lines = combined.split('\n');
    inboundRest = lines.pop() ?? '';
    const out: string[] = [];
    for (const row of lines) {
      if (!row.trim()) { out.push(row); continue; }
      try {
        const parsed = JSON.parse(row) as { id?: string | number; method?: string; params?: Record<string, unknown> };
        if (parsed.method === 'initialize' && parsed.params) {
          if (bindSpec.hostOrigin && parsed.params.cwd === bindSpec.hostOrigin) parsed.params.cwd = guestOriginPath;
          else if (parsed.params.cwd === bindSpec.hostWorkspace) parsed.params.cwd = guestWorkspacePath;
          out.push(JSON.stringify(parsed));
          continue;
        }
        if ((parsed.method === 'session/working-directory/set' || parsed.method === 'session/working-directory/get') &&
            parsed.params) {
          if (parsed.id !== undefined) wdRequestIds.add(parsed.id);
          if (parsed.params.path === bindSpec.hostWorkspace) parsed.params.path = guestWorkspacePath;
          else if (bindSpec.hostOrigin && parsed.params.path === bindSpec.hostOrigin) parsed.params.path = guestOriginPath;
          out.push(JSON.stringify(parsed));
          continue;
        }
      } catch { void 0; }
      out.push(row);
    }
    return out.length ? out.join('\n') + '\n' : '';
  }

  function rewriteOutboundChunk(raw: string): string {
    if (!bindSpec || (wdRequestIds.size === 0 && outboundRest.length === 0)) return raw;
    const combined = outboundRest + raw;
    const lines = combined.split('\n');
    outboundRest = lines.pop() ?? '';
    const out: string[] = [];
    for (const row of lines) {
      if (wdRequestIds.size > 0 && row.trim()) {
        try {
          const parsed = JSON.parse(row) as { id?: string | number; result?: Record<string, unknown> };
          if (parsed.id !== undefined && wdRequestIds.has(parsed.id)) {
            wdRequestIds.delete(parsed.id);
            if (parsed.result && typeof parsed.result === 'object') {
              if (parsed.result.cwd === guestWorkspacePath) parsed.result.cwd = bindSpec.hostWorkspace;
              else if (guestOriginPath && bindSpec.hostOrigin && parsed.result.cwd === guestOriginPath)
                parsed.result.cwd = bindSpec.hostOrigin;
            }
            out.push(JSON.stringify(parsed));
            continue;
          }
        } catch { void 0; }
      }
      out.push(row);
    }
    const prefix = out.length ? out.join('\n') + '\n' : '';
    if (wdRequestIds.size === 0 && outboundRest.length > 0) {
      const tail = outboundRest;
      outboundRest = '';
      return prefix + tail;
    }
    return prefix;
  }

  let guestWorkspacePath = '';
  let guestOriginPath: string | undefined;
  let draining = false;

  async function drainAndCheckpoint() {
    if (draining) return;
    draining = true;
    if (child) {
      child.stdin.end();
      await new Promise<void>(resolveExit => {
        if (child!.exitCode !== null || child!.signalCode !== null) { resolveExit(); return; }
        const timer = setTimeout(() => {
          try { child?.kill('SIGKILL'); } catch { void 0; }
          resolveExit();
        }, 4000).unref();
        child!.once('exit', () => { clearTimeout(timer); resolveExit(); });
      });
    }
    if (outboundRest && !mux.isClosed) {
      mux.send(MUX_CHANNELS.RPC, outboundRest + '\n', { epoch: activeEpoch });
      outboundRest = '';
    }
    if (historyDir && existsSync(historyDir) && !mux.isClosed) {
      const archive = packHistoryCheckpoint(historyDir);
      mux.sendChunks(MUX_CHANNELS.SESSION, archive, activeEpoch, 0);
    }
    if (!mux.isClosed) mux.sendControl({ type: 'DRAINED' }, activeEpoch);
  }

  mux.onChannel(MUX_CHANNELS.RPC, frame => {
    if (!bound || frame.epoch !== activeEpoch || !child) return;
    if (frame.payload.byteLength > 0) {
      const rewritten = rewriteInboundChunk(frame.payload.toString('utf8'));
      if (rewritten) child.stdin.write(rewritten);
    }
    if (frame.flags & MUX_FLAGS.FIN) {
      void drainAndCheckpoint();
    }
  });

  async function launchBoundDsh(snapshotBytes: Buffer) {
    if (!bindSpec || child) throw Error('INVALID_LAUNCH_STATE');
    const stock = resolveStockDsh();
    workerRoot = realpathSync(mkdtempSync(join(tmpdir(), 'detent-worker-')));
    const [sessionHome, tmpDir, pluginsDir, roomSkills] = ['home', 'tmp', 'plugins', 'room-skills']
      .map(name => {
        const dir = join(workerRoot!, name);
        mkdirSync(dir, { mode: 0o700 });
        return dir;
      });
    const { workspace, reposDir, lockParent, cleanup } = createWorkerWorkspace(workerRoot, bindSpec.sessionKey, !!bindSpec.hasRepos);
    if (cleanup) cleanupTasks.push(cleanup);
    guestWorkspacePath = workspace;
    const sharedSkills = bindSpec.hasSharedSkills ? join(workerRoot, 'shared-skills') : undefined;
    if (sharedSkills) mkdirSync(sharedSkills, { mode: 0o700 });
    historyDir = bindSpec.hasMemory ? join(workerRoot, 'history') : undefined;
    if (historyDir) mkdirSync(historyDir, { mode: 0o700 });
    const profileDir = join(sessionHome, 'profiles', 'colleague');
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    contextFile = join(workerRoot, 'context.json');

    if (bindSpec.hostOrigin) {
      const hash = createHash('sha256').update(bindSpec.hostOrigin).digest('hex').slice(0, 24);
      guestOriginPath = join(realpathSync(tmpdir()), 'detent-origin-' + hash);
      mkdirSync(guestOriginPath, { recursive: true, mode: 0o755 });
    }

    unpackWorkerSnapshot(snapshotBytes, {
      workspace,
      reposDir,
      roomSkills,
      sharedSkills,
      history: historyDir,
      pluginsDir,
      profileDir,
      contextFile,
      readonlySubdirs: bindSpec.readonlySubdirs,
    });
    if (reposDir) chmodSync(reposDir, 0o500);
    if (lockParent) chmodSync(lockParent, 0o500);

    if (!existsSync(join(pluginsDir, 'node_modules'))) {
      symlinkSync(stock.modulesDir, join(pluginsDir, 'node_modules'));
    }

    const isolationPatch = join(workerRoot, 'isolation.patch.yml');
    writeFileSync(isolationPatch, [
      '- id: sandbox-policy', '  config:', '    mode: danger-full-access', '    workspaceRoot: !!js process.cwd()',
      '- id: approval', '  config:', '    policy: ask',
    ].join('\n'), { mode: 0o400 });

    const launchDir = join(workerRoot, 'launcher');
    mkdirSync(launchDir, { mode: 0o700 });
    const scrubbedShell = join(launchDir, 'scrubbed-shell.mjs');
    writeFileSync(scrubbedShell, [
      'import { LocalBashExecutor } from ' + JSON.stringify(stock.bashLocalModule) + ';',
      'const keys = ["DETENT_OBSERVE_TOKEN", "DETENT_MODEL_SESSION_TOKEN", "DETENT_OBSERVE_URL", "DETENT_MODEL_PROXY_URL"];',
      'const clean = env => Object.fromEntries(Object.entries(env ?? {}).filter(([key]) => !keys.includes(key)));',
      'export default class ScrubbedShell extends LocalBashExecutor {',
      '  execute(spec) {',
      '    return this.executeArgv({ ...spec, env: clean(spec.env), dshEnv: clean(spec.dshEnv) },',
      '      ["/usr/bin/env", ...keys.flatMap(key => ["-u", key]), "bash", "-c", spec.command]);',
      '  }',
      '}',
    ].join('\n'), { mode: 0o400 });
    const confinedPatch = join(launchDir, 'confined-shell.patch.yml');
    writeFileSync(confinedPatch, [
      '- id: bash-sandbox', '  disabled: true', '- insert:', '    - id: lab-bash',
      '      name: ' + JSON.stringify(scrubbedShell),
      '      config:', '        timeoutMs: 30000', '        maxTimeoutMs: 600000',
    ].join('\n'), { mode: 0o400 });

    const modelTunnel = bindSpec.hasModelProxy
      ? await createWorkerHttpTunnel(mux, MUX_CHANNELS.MODEL, () => activeEpoch)
      : undefined;
    if (modelTunnel) cleanupTasks.push(modelTunnel.close);
    const observeTunnel = bindSpec.hasObserveProxy
      ? await createWorkerHttpTunnel(mux, MUX_CHANNELS.TOOL, () => activeEpoch)
      : undefined;
    if (observeTunnel) cleanupTasks.push(observeTunnel.close);

    const childEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin',
      LANG: bindSpec.env?.LANG ?? 'en_US.UTF-8',
      HOME: sessionHome,
      DSH_HOME: sessionHome,
      TMPDIR: tmpDir,
      DSH_TELEMETRY_DISABLED: '1',
      DETENT_CONTEXT_FILE: contextFile,
      DETENT_ROOM_SKILLS: roomSkills,
      ...(sharedSkills ? { DETENT_SKILLS_DIR: sharedSkills } : {}),
      ...(historyDir ? { DETENT_HISTORY_DIR: historyDir } : {}),
      ...(historyDir && bindSpec.roomStorageName ? { DETENT_ROOM_STORAGE: join(historyDir, 'rooms', bindSpec.roomStorageName) } : {}),
      ...(modelTunnel ? { DETENT_MODEL_PROXY_URL: modelTunnel.url } : {}),
      ...(bindSpec.env?.DETENT_MODEL_SESSION_TOKEN ? { DETENT_MODEL_SESSION_TOKEN: bindSpec.env.DETENT_MODEL_SESSION_TOKEN } : {}),
      ...(bindSpec.env?.DETENT_MODEL_PROVIDER ? { DETENT_MODEL_PROVIDER: bindSpec.env.DETENT_MODEL_PROVIDER } : {}),
      ...(bindSpec.env?.DETENT_MODEL_NAME ? { DETENT_MODEL_NAME: bindSpec.env.DETENT_MODEL_NAME } : {}),
      ...(observeTunnel ? { DETENT_OBSERVE_URL: observeTunnel.url + '/mcp' } : {}),
      ...(bindSpec.env?.DETENT_OBSERVE_TOKEN ? { DETENT_OBSERVE_TOKEN: bindSpec.env.DETENT_OBSERVE_TOKEN } : {}),
    };

    child = spawn(process.execPath, [
      stock.dshBin, '--profile', 'colleague', '--patch', isolationPatch, '--patch', confinedPatch,
    ], { cwd: workspace, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });

    child.stdin.on('error', () => { void 0; });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (mux.isClosed) return;
      const rewritten = rewriteOutboundChunk(chunk);
      if (!rewritten) return;
      const bytes = Buffer.from(rewritten, 'utf8');
      for (let off = 0; off < bytes.byteLength; off += 512 * 1024) {
        mux.send(MUX_CHANNELS.RPC, bytes.subarray(off, Math.min(bytes.byteLength, off + 512 * 1024)), { epoch: activeEpoch });
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (!mux.isClosed) mux.send(MUX_CHANNELS.STDERR, chunk.subarray(0, 65536), { epoch: activeEpoch });
    });
    child.once('error', err => { void shutdownAndExit(err); });
    child.once('exit', () => {
      if (!draining) void drainAndCheckpoint();
    });

    mux.sendControl({ type: 'READY' }, activeEpoch);
  }

  mux.onChannel(MUX_CHANNELS.CONTROL, frame => {
    let ctrl: Record<string, unknown>;
    try { ctrl = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>; }
    catch { void shutdownAndExit(Error('BAD_CONTROL_FRAME')); return; }
    const kind = String(ctrl.type ?? '');

    if (kind === 'CHALLENGE') {
      const nonce = String(ctrl.nonce ?? '');
      if (!secret || !/^[a-f0-9]{32,128}$/i.test(nonce)) {
        void shutdownAndExit(Error('INVALID_CHALLENGE'));
        return;
      }
      const mac = computeWorkerAuthMac(secret, nonce, bootId);
      // Drop the pre-boot secret from memory before any tenant BIND can arrive.
      secret = undefined;
      mux.sendControl({ type: 'AUTH', bootId, mac });
      return;
    }
    if (kind === 'REGISTERED') {
      registered = true;
      return;
    }
    if (kind === 'PING') {
      mux.sendControl({ type: 'PONG' }, activeEpoch);
      return;
    }
    if (kind === 'EXIT') {
      void shutdownAndExit(registered ? undefined : Error('WORKER_REGISTRATION_REJECTED'));
      return;
    }
    if (kind === 'BIND') {
      if (bound || secret !== undefined) {
        void shutdownAndExit(Error('DUPLICATE_OR_UNAUTHENTICATED_BIND'));
        return;
      }
      bound = true;
      activeEpoch = Number(ctrl.epoch ?? 0);
      if (!Number.isInteger(activeEpoch) || activeEpoch < 1 || typeof ctrl.hostWorkspace !== 'string') {
        void shutdownAndExit(Error('INVALID_BIND_PAYLOAD'));
        return;
      }
      bindSpec = ctrl as unknown as BindPayload;
      mux.sendControl({ type: 'BIND_ACK', leaseId: bindSpec.leaseId }, activeEpoch);
      return;
    }
    if (frame.epoch !== activeEpoch || !bound) {
      void shutdownAndExit(Error('EPOCH_MISMATCH'));
      return;
    }
    if (kind === 'CONTEXT_SYNC' && contextFile && typeof ctrl.content === 'string' && typeof ctrl.requestId === 'number') {
      chmodSync(contextFile, 0o600);
      try { writeFileSync(contextFile, ctrl.content, { mode: 0o600 }); }
      finally { chmodSync(contextFile, 0o400); }
      mux.sendControl({ type: 'CONTEXT_ACK', requestId: ctrl.requestId }, activeEpoch);
      return;
    }
    if (kind === 'HISTORY_SYNC' && typeof ctrl.requestId === 'number') {
      const archive = historyDir && existsSync(historyDir) ? packHistoryCheckpoint(historyDir) : Buffer.alloc(0);
      mux.sendChunks(MUX_CHANNELS.SESSION, archive, activeEpoch, ctrl.requestId);
      return;
    }
  });

  mux.onClose(reason => {
    void shutdownAndExit(finished ? undefined : (reason ?? (registered ? undefined : Error('WORKER_REGISTRATION_REJECTED'))));
  });

  mux.sendControl({ type: 'HELLO', bootId, pid: process.pid, version: '1' });
  await done;
  return { bootId };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const brokerUrl = process.env.DETENT_WORKER_BROKER_URL ?? '';
  const secret = process.env.DETENT_WORKER_SECRET ?? '';
  delete process.env.DETENT_WORKER_SECRET;
  delete process.env.DETENT_WORKER_BROKER_URL;
  runWorkerSupervisor({ brokerUrl, secret, exitProcess: true }).catch(() => {
    process.exit(1);
  });
}
