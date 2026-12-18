import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { packHistoryCheckpoint, packWorkerSnapshot, unlockTree, unpackHistoryCheckpoint, unpackWorkerSnapshot } from '../src/isolation/bundle.js';
import { BoundedLineRelay, MUX_CHANNELS, MuxConnection } from '../src/isolation/mux.js';
import {
  closeProcessWorkerBroker,
  computeWorkerAuthMac,
  ensureProcessWorkerBroker,
  runWorkerSupervisor,
  WorkerPoolBroker,
  WorkerPoolIsolationDriver,
} from '../src/index.js';
import { materializeReadOnlySnapshot, git } from '../../executor/connectors/git.ts';
import { memoryPartition } from '../../executor/lab/memory.ts';
import { openLab } from '../../executor/index.ts';
import { bash, identity, observe, outputs, upstream } from '../../executor/tests/fixture.ts';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await closeProcessWorkerBroker();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tempDir(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => { unlockTree(dir); rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

async function loopbackBlocked(): Promise<boolean> {
  if (process.env.DETENT_TEST_OFFLINE === '1') return true;
  const srv = createServer();
  try {
    await new Promise<void>((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', () => res()); });
    const addr = srv.address();
    if (!addr || typeof addr === 'string') return true;
    await new Promise<void>((res, rej) => {
      const sock = connect(addr.port, '127.0.0.1', () => { sock.destroy(); res(); });
      sock.once('error', rej);
    });
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EPERM') return true;
    throw err;
  } finally {
    await new Promise<void>(res => srv.close(() => res()));
  }
}

it('enforces RPC line length limits and bundle path/symlink/mode hygiene offline', () => {
  const relay = new BoundedLineRelay(32);
  expect(relay.accept(Buffer.from('{"jsonrpc":"2.0"}\n')).toString()).toBe('{"jsonrpc":"2.0"}\n');
  relay.accept(Buffer.from('0123456789abcdef'));
  expect(() => relay.accept(Buffer.from('0123456789abcdef0'))).toThrow('RPC_LINE_LIMIT');

  const src = tempDir('detent-bundle-src-');
  const ws = join(src, 'workspace'), skills = join(src, 'skills'), ctx = join(src, 'context.json');
  mkdirSync(join(ws, 'hub'), { recursive: true });
  mkdirSync(join(skills, 'demo'), { recursive: true });
  writeFileSync(join(ws, 'hub/README.md'), 'hello\n');
  writeFileSync(join(skills, 'demo/SKILL.md'), '---\nname: demo\ndescription: d\n---\n', { mode: 0o400 });
  writeFileSync(ctx, '{"ok":true}', { mode: 0o400 });

  const packed = packWorkerSnapshot({ workspace: ws, roomSkills: skills, contextFile: ctx });
  const dst = tempDir('detent-bundle-dst-');
  const outWs = join(dst, 'workspace'), outSkills = join(dst, 'skills'), outCtx = join(dst, 'context.json');
  mkdirSync(outWs);
  mkdirSync(outSkills);
  unpackWorkerSnapshot(packed, { workspace: outWs, roomSkills: outSkills, contextFile: outCtx, readonlySubdirs: ['hub'] });
  expect(readFileSync(join(outWs, 'hub/README.md'), 'utf8')).toBe('hello\n');
  expect(statSync(join(outSkills, 'demo/SKILL.md')).mode & 0o777).toBe(0o400);
  expect(statSync(outCtx).mode & 0o777).toBe(0o400);

  // Symlinks in snapshots or history checkpoints are rejected.
  symlinkSync(ctx, join(ws, 'escape'));
  expect(() => packWorkerSnapshot({ workspace: ws, contextFile: ctx })).toThrow('UNSAFE_BUNDLE_SYMLINK');

  const wHist = tempDir('detent-whist-');
  mkdirSync(join(wHist, 'sessions/s1'), { recursive: true, mode: 0o700 });
  writeFileSync(join(wHist, 'sessions/s1/session.v4.jsonl'), '{"seq":0}\n');
  writeFileSync(join(wHist, '.hidden-evil'), 'ignored');
  const histBytes = packHistoryCheckpoint(wHist);
  const hHist = tempDir('detent-hhist-');
  unpackHistoryCheckpoint(histBytes, hHist);
  expect(readFileSync(join(hHist, 'sessions/s1/session.v4.jsonl'), 'utf8')).toBe('{"seq":0}\n');
  expect(() => readFileSync(join(hHist, '.hidden-evil'))).toThrow();
});

it('rejects bad secrets, replayed bootIds, and permanently evicts a worker on BIND timeout', async context => {
  if (await loopbackBlocked()) context.skip('loopback sockets blocked by outer Seatbelt');
  const secret = randomBytes(32).toString('hex');
  const broker = await WorkerPoolBroker.start({ secret, bindTimeoutMs: 250, acquireTimeoutMs: 500 });
  cleanups.push(() => broker.close());
  const url = 'tcp://127.0.0.1:' + broker.port;

  // Wrong secret is rejected during authentication.
  await expect(runWorkerSupervisor({
    brokerUrl: url,
    secret: randomBytes(32).toString('hex'),
    connectRetries: 0,
    exitProcess: false,
  })).rejects.toThrow();
  expect(broker.idleCount()).toBe(0);

  // Register a raw mock worker with a fixed bootId, then attempt replay of the same bootId.
  const fixedBoot = randomUUID();
  const sock1 = await new Promise<ReturnType<typeof connect>>((res, rej) => {
    const s = connect(broker.port, '127.0.0.1', () => res(s));
    s.once('error', rej);
  });
  const mux1 = new MuxConnection(sock1);
  cleanups.push(() => mux1.destroy());
  await new Promise<void>((res, rej) => {
    mux1.onChannel(MUX_CHANNELS.CONTROL, frame => {
      const ctrl = JSON.parse(frame.payload.toString('utf8')) as { type: string; nonce?: string };
      if (ctrl.type === 'CHALLENGE') {
        mux1.sendControl({ type: 'AUTH', bootId: fixedBoot, mac: computeWorkerAuthMac(secret, ctrl.nonce!, fixedBoot) });
      } else if (ctrl.type === 'REGISTERED') res();
    });
    mux1.onClose(() => rej(Error('CLOSED_EARLY')));
    mux1.sendControl({ type: 'HELLO', bootId: fixedBoot, pid: 1, version: '1' });
  });
  expect(broker.idleCount()).toBe(1);

  // Replaying fixedBoot on a second connection is immediately evicted.
  await expect(runWorkerSupervisor({
    brokerUrl: url,
    secret,
    bootId: fixedBoot,
    connectRetries: 0,
    exitProcess: false,
  })).rejects.toThrow();

  // Notice mux1 ignores BIND (no BIND_ACK): activating a bridge must evict mux1 and NEVER return it to IDLE.
  const root = tempDir('detent-wp-spec-');
  const [workspace, sessionHome, tmp] = ['workspace', 'home', 'tmp'].map(name => {
    const p = join(root, name);
    mkdirSync(p, { mode: 0o700 });
    return p;
  });
  const instructions = join(root, 'context.json');
  writeFileSync(instructions, '{}', { mode: 0o400 });
  const driver = new WorkerPoolIsolationDriver(broker);
  const launch = driver.prepareLaunch({ workspace, sessionHome, tmpDir: tmp, readonlyPaths: [], patches: [], instructions });
  cleanups.push(launch.cleanup);

  const bridgeExit = await new Promise<number | null>(res => {
    const proc = spawn(process.execPath, [launch.dshBin], { stdio: ['pipe', 'pipe', 'pipe'] });
    proc.once('exit', code => res(code));
  });
  expect(bridgeExit).not.toBe(0);
  expect(broker.idleCount()).toBe(0);
  expect(mux1.isClosed).toBe(true);
});

function spawnOneShotWorkerProcess(brokerPort: number, secret: string): ChildProcess {
  const supervisorScript = resolve('dist/runtime/src/isolation/worker-supervisor.js');
  const child = spawn(process.execPath, [supervisorScript], {
    env: {
      PATH: process.env.PATH,
      DETENT_WORKER_BROKER_URL: 'tcp://127.0.0.1:' + brokerPort,
      DETENT_WORKER_SECRET: secret,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  cleanups.push(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  return child;
}

it('runs stock DSH in a one-shot worker, scrubs secrets, exits PID 1 on suspend, and cold-resumes on a new worker', async context => {
  if (await loopbackBlocked()) context.skip('loopback sockets blocked by outer Seatbelt');
  const secret = randomBytes(32).toString('hex');
  const probe = await WorkerPoolBroker.start({ secret, port: 0 });
  const port = probe.port;
  await probe.close();

  vi.stubEnv('DETENT_ISOLATION_DRIVER', 'worker-pool');
  vi.stubEnv('DETENT_WORKER_BROKER_HOST', '127.0.0.1');
  vi.stubEnv('DETENT_WORKER_BROKER_PORT', String(port));
  vi.stubEnv('DETENT_WORKER_SECRET', secret);

  const broker = (await ensureProcessWorkerBroker())!;
  expect(broker.port).toBe(port);

  // Prepare a real Git source repo and a partitioned memory directory on the Host.
  const repo = tempDir('detent-wp-repo-');
  git(repo, ['init', '-q', '--template=']);
  git(repo, ['config', 'user.email', 'test@detent.local']);
  git(repo, ['config', 'user.name', 'Detent Test']);
  writeFileSync(join(repo, 'service.txt'), 'order_api_v1\n');
  git(repo, ['add', 'service.txt']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const checkDir = tempDir('detent-wp-snap-');
  const headSha = materializeReadOnlySnapshot(repo, checkDir);

  const memoryDir = tempDir('detent-wp-mem-');
  const who = { ...identity, projectId: '2', internal: false };
  const sibling = memoryPartition(memoryDir, { ...who, audience: 'public' });
  const siblingSentinel = join(sibling.history, 'sentinel');
  writeFileSync(siblingSentinel, 'top-secret-sibling');

  // Spawn Worker #1 as an isolated OS process running compiled worker-supervisor.js.
  const worker1 = spawnOneShotWorkerProcess(port, secret);
  for (let i = 0; i < 40 && broker.idleCount() === 0; i++) await delay(50);
  expect(broker.idleCount()).toBe(1);

  const marker = 'MARKER_' + randomUUID();
  let turn = 1;
  const model = await upstream(req => {
    const seen = outputs(req);
    if (turn === 1) {
      if (!seen.length) return observe('capabilities');
      if (seen.length === 1) {
        return bash(`node --input-type=module -e '
          import { readFileSync, openSync, writeFileSync } from "node:fs";
          const leaked = ["DETENT_WORKER_SECRET", "DEEPSEEK_API_KEY", "DETENT_OBSERVE_TOKEN", "DETENT_MODEL_SESSION_TOKEN"]
            .filter(k => Boolean(process.env[k]));
          if (leaked.length) { console.error("LEAK:" + leaked.join(",")); process.exit(1); }
          const txt = readFileSync("service.txt", "utf8").trim();
          const skill = process.env.DETENT_ROOM_SKILLS + "/patch-replay/SKILL.md";
          readFileSync(skill);
          try { openSync(skill, "r+"); process.exit(1); } catch (e) { if (!["EACCES","EPERM","EROFS"].includes(e.code)) throw e; }
          writeFileSync(process.env.DETENT_HISTORY_DIR + "/positive", "persisted-ok");
          console.log("WORKER1_OK:" + txt);
        '`);
      }
      return 'turn1-complete';
    }
    return 'turn2-resumed';
  });

  const sessionId = 'session-' + randomUUID().replaceAll('-', '');
  const lab1 = await openLab({
    ...model.config,
    memoryDir,
    sessionId,
    sources: { git: { repo, level: 'internal' } },
    testDriver: undefined,
  }, who, async () => true);

  expect(lab1.isolation).toBe('worker-pool');
  expect(lab1.revision).toBe(headSha);

  const res1 = await lab1.run('First turn ' + marker);
  expect(res1.finishReason).toBe('completed');
  const turn1Outputs = outputs(model.requests.at(-1)!);
  expect(turn1Outputs[0]).toContain('capabilities');
  expect(turn1Outputs[1]).toContain('WORKER1_OK:order_api_v1');

  // Cold-suspend: closing lab1 checkpoints history back to Host and causes Worker #1 PID 1 to exit(0)!
  const worker1Exit = new Promise<number | null>(res => {
    if (worker1.exitCode !== null) { res(worker1.exitCode); return; }
    worker1.once('exit', code => res(code));
  });
  await lab1.close();
  expect(await worker1Exit).toBe(0);
  expect(broker.idleCount()).toBe(0);

  const callerMem = memoryPartition(memoryDir, who);
  expect(realpathSync(join(callerMem.history, 'positive'))).toBeTruthy();

  // Cold-resume: spawn brand-new Worker #2 and resume the exact same sessionId!
  turn = 2;
  const worker2 = spawnOneShotWorkerProcess(port, secret);
  for (let i = 0; i < 40 && broker.idleCount() === 0; i++) await delay(50);
  expect(broker.idleCount()).toBe(1);

  const lab2 = await openLab({
    ...model.config,
    memoryDir,
    sessionId,
    sources: { git: { repo, level: 'internal' } },
    testDriver: undefined,
  }, who, async () => true);

  const worker2Exit = new Promise<number | null>(res => {
    if (worker2.exitCode !== null) { res(worker2.exitCode); return; }
    worker2.once('exit', code => res(code));
  });
  const res2 = await lab2.run('Second turn after cold wakeup');
  expect(res2.finishReason).toBe('completed');
  await lab2.close();
  expect(await worker2Exit).toBe(0);

  // Verify Turn 2's model request carries Turn 1's marker from restored DSH V4 JSONL history!
  expect(JSON.stringify(model.requests.at(-1)?.messages)).toContain(marker);
  expect(model.failures).toEqual([]);
}, 45_000);
