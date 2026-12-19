import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { packHistoryCheckpoint, packWorkerSnapshot, unlockTree, unpackHistoryCheckpoint, unpackWorkerSnapshot } from '../src/isolation/bundle.js';
import {
  closeProcessWorkerBroker,
  ensureProcessWorkerBroker,
  runWorkerSupervisor,
  selectIsolationDriver,
  WorkerPoolBroker,
  WorkerPoolIsolationDriver,
} from '../src/index.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  await closeProcessWorkerBroker();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tempDir(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => { unlockTree(dir); rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

it('enforces bundle path/symlink/mode hygiene offline', () => {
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

it('fails closed for all legacy 2-Zone worker-pool entrypoints and unknown drivers', async () => {
  const secret = randomBytes(32).toString('hex');
  await expect(ensureProcessWorkerBroker({ DETENT_ISOLATION_DRIVER: 'worker-pool', DETENT_WORKER_SECRET: secret }))
    .rejects.toThrow('WORKER_POOL_DISABLED');
  await expect(ensureProcessWorkerBroker({ DETENT_ISOLATION_DRIVER: 'bogus-driver' }))
    .rejects.toThrow('UNSUPPORTED_ISOLATION_DRIVER');
  expect(() => selectIsolationDriver('darwin', { DETENT_ISOLATION_DRIVER: 'worker-pool' }))
    .toThrow('WORKER_POOL_DISABLED');
  expect(() => selectIsolationDriver('linux', { DETENT_ISOLATION_DRIVER: 'bogus-driver' }))
    .toThrow('UNSUPPORTED_ISOLATION_DRIVER');
  await expect(WorkerPoolBroker.start({ secret })).rejects.toThrow('WORKER_POOL_DISABLED');
  const broker = new WorkerPoolBroker();
  const driver = new WorkerPoolIsolationDriver(broker);
  expect(() => driver.prepareLaunch({ workspace: '/tmp/ws', sessionHome: '/tmp/h', tmpDir: '/tmp/t', readonlyPaths: [], patches: [], instructions: '/tmp/ctx' }))
    .toThrow('WORKER_POOL_DISABLED');
  await expect(runWorkerSupervisor({ brokerUrl: 'tcp://127.0.0.1:3004', secret, exitProcess: false }))
    .rejects.toThrow('WORKER_POOL_DISABLED');
});

it('refuses to start the standalone worker-supervisor CLI entrypoint', async () => {
  const supervisorScript = resolve('dist/runtime/src/isolation/worker-supervisor.js');
  const result = await new Promise<{ code: number | null; stderr: string }>(res => {
    const child = spawn(process.execPath, [supervisorScript], {
      env: {
        PATH: process.env.PATH,
        DETENT_WORKER_BROKER_URL: 'tcp://127.0.0.1:3004',
        DETENT_WORKER_SECRET: randomBytes(32).toString('hex'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('exit', code => res({ code, stderr }));
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('WORKER_POOL_DISABLED');
});
