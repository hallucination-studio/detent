import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Duplex } from 'node:stream';
import { Context } from '@deepseek-ai/cordis';
import { SshFileSystem } from '@deepseek-ai/dsh-fs-ssh';
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy';
import { PersistedSessionDataService } from '@deepseek-ai/dsh-session-data-persisted';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { SshSandboxProvider } from '@deepseek-ai/dsh-sandbox-ssh';
import { SshSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-ssh';
import { afterEach, describe, expect, it } from 'vitest';
import type { SshConnection } from '@deepseek-ai/dsh-ssh';
import {
  ExecutionSshService,
  MacosSeatbeltDriver,
  buildRootlessHelperArgs,
  type SshServiceContract,
} from '../src/execution/index.js';

const require = createRequire(import.meta.url);
const helperEntry = require.resolve('@deepseek-ai/dsh-ssh/helper');
const helperHash = createHash('sha256').update(readFileSync(helperEntry)).digest('hex');
const repoRoot = resolve(dirname(helperEntry), '../../../..');
const helperMuxEntry = join(repoRoot, 'dist/runtime/src/helper/main.js');
const helperDir = join(repoRoot, 'dist/runtime/src');

// Compile-time check that both ExecutionSshService and SshConnection satisfy SshServiceContract.
type _AssertImpl = ExecutionSshService extends SshServiceContract ? true : never;
type _AssertUpstream = SshConnection extends SshServiceContract ? true : never;
const _contractCheck: _AssertImpl & _AssertUpstream = true;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function spawnMuxSubprocess(workspace: string): { carrier: Duplex; close: () => Promise<void> } {
  const child = spawn(process.execPath, [helperMuxEntry], {
    cwd: workspace,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: workspace,
      TMPDIR: '/tmp',
      DETENT_HELPER_ENTRY: helperEntry,
      DETENT_HELPER_HASH: helperHash,
      DETENT_HELPER_TMP: '/tmp',
    },
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4096);
  });
  const carrier = new Duplex({
    allowHalfOpen: true,
    read() {
      child.stdout.resume();
    },
    write(chunk: Buffer | string, encoding: BufferEncoding, cb: (err?: Error | null) => void) {
      if (child.stdin.write(chunk, encoding)) cb();
      else child.stdin.once('drain', () => cb());
    },
    final(cb: (err?: Error | null) => void) {
      child.stdin.end(() => cb());
    },
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (!carrier.push(chunk)) child.stdout.pause();
  });
  child.stdout.on('end', () => carrier.push(null));
  child.once('close', () => {
    if (!carrier.destroyed) carrier.destroy(new Error(`helper-mux closed: ${stderr}`));
  });
  return {
    carrier,
    close: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>(r => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            r();
          }, 1500);
          t.unref?.();
          child.once('close', () => {
            clearTimeout(t);
            r();
          });
        });
      }
      carrier.destroy();
    },
  };
}

async function mountSshStack(carrier: Duplex, workspace: string, opts?: { requestTimeoutMs?: number; hash?: string }) {
  const ctx = new Context();
  const dataFiber = await ctx.plugin(PersistedSessionDataService);
  await dataFiber.await();
  const projFiber = await ctx.plugin(SessionProjectionRegistry);
  await projFiber.await();
  const sshFiber = await ctx.plugin(ExecutionSshService, {
    carrier,
    workspace,
    helperHash: opts?.hash ?? helperHash,
    requestTimeoutMs: opts?.requestTimeoutMs ?? 15_000,
    leaseMs: 15_000,
  });
  await sshFiber.await();
  const policyFiber = await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: workspace });
  await policyFiber.await();
  const fsFiber = await ctx.plugin(SshFileSystem);
  await fsFiber.await();
  const subFiber = await ctx.plugin(SshSubprocessRuntime);
  await subFiber.await();
  const sbFiber = await ctx.plugin(SshSandboxProvider);
  await sbFiber.await();
  cleanups.push(async () => {
    for (const fiber of [sbFiber, subFiber, fsFiber, policyFiber, sshFiber, projFiber, dataFiber]) {
      await fiber.dispose().catch(() => undefined);
    }
  });
  return { ctx, ssh: ctx.get('ssh') as unknown as ExecutionSshService };
}

describe('ExecutionSshService + detent-helper-mux + real stock dsh-ssh/helper', () => {
  it('supports compile-time contract, large streaming files, binary bytes, symlinks, bash, wait=true, and cancellation', async () => {
    expect(_contractCheck).toBe(true);
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'detent-exec-')));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));

    const mux = spawnMuxSubprocess(workspace);
    cleanups.push(mux.close);
    // Use a short administrative requestTimeoutMs (600ms) to verify wait=true bypasses it.
    const { ctx, ssh } = await mountSshStack(mux.carrier, workspace, { requestTimeoutMs: 600 });

    const hello = await ssh.ready;
    expect(hello.hash).toBe(helperHash);
    expect(hello.kind).toBe('node-script');

    // No verified PTC bootstrap => explicitly refuses with PTC_UNAVAILABLE (never falls back locally).
    expect(() => ssh.ptcLaunch).toThrowError(expect.objectContaining({ code: 'PTC_UNAVAILABLE' }));

    // Forged stream endpoints outside hello.root or unregistered processId are rejected.
    await expect(ssh.connectStream({ path: '/etc/passwd', capability: 'a'.repeat(64) })).rejects.toThrow();
    await expect(ssh.connectStream({ path: `${hello.root}/00000000-0000-0000-0000-000000000000/stdout`, capability: 'a'.repeat(64) })).rejects.toThrow();

    // Small text write/read + symlink lstat.
    const fileTarget = await ctx.fs.resolve(join(workspace, 'note.txt'));
    await ctx.fs.writeText(fileTarget, 'hello-zone-3');
    expect(await ctx.fs.readText(fileTarget)).toBe('hello-zone-3');
    const linkPath = join(workspace, 'note.link');
    symlinkSync(join(workspace, 'note.txt'), linkPath);
    const linkInfo = await ctx.fs.lstat(linkPath);
    expect(linkInfo?.type).toBe('symlink');

    // Binary write/read round-trip (1 MiB random-like bytes).
    const binData = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < binData.length; i++) binData[i] = (i * 31 + 17) & 0xff;
    const binTarget = await ctx.fs.resolve(join(workspace, 'blob.bin'));
    await ctx.fs.writeBytes(binTarget, binData);
    const readBack = await ctx.fs.readBytes(binTarget, undefined, 2 * 1024 * 1024);
    expect(Buffer.from(readBack).equals(binData)).toBe(true);

    // Large text streaming (> 8 MiB exceeds readText frame limit, succeeds via streamText).
    const largeLine = '0123456789abcdef'.repeat(64) + '\n'; // 1025 bytes
    const lineCount = 8600; // ~8.8 MiB
    const largePath = join(workspace, 'large.txt');
    const gen = ctx.subprocess.spawn({
      argv: [process.execPath, '-e', `const fs=require('node:fs'); const s=${JSON.stringify(largeLine)}; fs.writeFileSync(${JSON.stringify(largePath)}, s.repeat(${lineCount}));`],
      cwd: workspace,
      graceMs: 2000,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    });
    expect((await gen.done).exitCode).toBe(0);
    const largeTarget = await ctx.fs.resolve(largePath);
    let streamedBytes = 0;
    for await (const chunk of await ctx.fs.streamText(largeTarget)) {
      streamedBytes += Buffer.byteLength(chunk, 'utf8');
    }
    expect(streamedBytes).toBe(largeLine.length * lineCount);

    // Long-running subprocess outlasting requestTimeoutMs (600ms) succeeds because subprocess-ssh passes wait=true.
    const slow = ctx.subprocess.spawn({
      argv: [process.execPath, '-e', 'setTimeout(() => { console.log("survived-timeout"); console.error("err-line"); }, 950)'],
      cwd: workspace,
      graceMs: 2000,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    });
    let out = '';
    let err = '';
    const outEnd = new Promise<void>(r => { slow.stdout?.on('data', (c: Buffer) => { out += c.toString('utf8'); }); slow.stdout?.once('end', () => r()); });
    const errEnd = new Promise<void>(r => { slow.stderr?.on('data', (c: Buffer) => { err += c.toString('utf8'); }); slow.stderr?.once('end', () => r()); });
    const [slowDone] = await Promise.all([slow.done, outEnd, errEnd]);
    expect(slowDone.exitCode).toBe(0);
    expect(out.trim()).toBe('survived-timeout');
    expect(err.trim()).toBe('err-line');

    // AbortSignal cancellation stops a long-running subprocess promptly.
    const abort = new AbortController();
    const doomed = ctx.subprocess.spawn({
      argv: [process.execPath, '-e', 'setTimeout(() => console.log("never"), 60000)'],
      cwd: workspace,
      graceMs: 1000,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(new Error('cancel-now')), 120);
    await expect(doomed.done.then(r => r.exitCode)).resolves.not.toBe(0);
  }, 30_000);

  it('refuses mismatched helperHash without falling back locally', async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'detent-exec-bad-')));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    const mux = spawnMuxSubprocess(workspace);
    cleanups.push(mux.close);
    const ctx = new Context();
    await expect(
      ctx.plugin(ExecutionSshService, {
        carrier: mux.carrier,
        workspace,
        helperHash: '0'.repeat(64),
        requestTimeoutMs: 5000,
      }),
    ).rejects.toThrow();
  });
});

describe('LinuxRootlessDriver argv builder', () => {
  it('builds a hardened --network=none rootless argv with zero secrets and rejects non-ephemeral levels', () => {
    const args = buildRootlessHelperArgs(
      {
        leaseId: 'lease/001',
        level: 'strict-ephemeral',
        workspace: '/var/lib/detent/ws/1',
        helper: {
          kind: 'node-script',
          node: '/opt/detent-helper/node',
          helperPath: '/opt/detent-helper/helper.js',
          helperHash: 'a'.repeat(64),
        },
      },
      { image: 'ghcr.io/example/app:1.0' },
      'detent-lease-001',
      p => p,
    );
    expect(args).toContain('--network=none');
    expect(args).toContain('--read-only');
    expect(args).toContain('--cap-drop=ALL');
    expect(args).toContain('--security-opt=no-new-privileges:true');
    expect(args.join(' ')).toContain('dst=/opt/detent-helper,bind-recursive=disabled,readonly');
    expect(args.join(' ')).not.toMatch(/docker\.sock|DEEPSEEK_API_KEY|MYSQL_PASSWORD|DETENT_MODEL|DETENT_OBSERVE/);
    expect(() =>
      buildRootlessHelperArgs(
        {
          leaseId: 'lease-2',
          level: 'strict-retiring-pool',
          workspace: '/var/lib/detent/ws/2',
          helper: { kind: 'node-script', node: '/opt/detent-helper/node', helperPath: '/opt/detent-helper/helper.js', helperHash: 'a'.repeat(64) },
        },
        { image: 'ghcr.io/example/app:1.0' },
        'detent-lease-2',
        p => p,
      ),
    ).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_ISOLATION_LEVEL' }));
  });
});

describe.runIf(process.platform === 'darwin')('MacosSeatbeltDriver', () => {
  it('runs stock dsh-ssh/helper through Seatbelt with dev-only metadata and blocked network', async context => {
    const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '--', '/usr/bin/true'], { encoding: 'utf8' });
    if (probe.status !== 0 && probe.stderr.trim() === 'sandbox-exec: sandbox_apply: Operation not permitted') {
      context.skip('sandbox_apply: Operation not permitted (outer Seatbelt)');
    }
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'detent-sb-ws-')));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    const driver = new MacosSeatbeltDriver({ helperMuxEntry, helperDir, repoRoot });
    const lease = await driver.allocate({
      leaseId: 'sb-test',
      level: 'strict-ephemeral',
      workspace,
      helper: { kind: 'node-script', node: process.execPath, helperPath: helperEntry, helperHash },
    });
    cleanups.push(() => lease.destroy());
    expect(lease.isolation.boundary).toBe('seatbelt');
    expect(lease.isolation.exclusive).toBe('dev-only');
    expect(lease.isolation.networkRestricted).toBe(true);

    const { ctx } = await mountSshStack(lease.transport.stream, workspace).catch(err => {
      throw new Error(`${err instanceof Error ? err.message : String(err)}\nstderr: ${lease.diagnosticTail()}`);
    });
    const proc = ctx.subprocess.spawn({
      argv: [process.execPath, '-e', 'fetch("http://192.0.2.1",{signal:AbortSignal.timeout(800)}).then(()=>process.exit(1),()=>console.log("net-blocked"))'],
      cwd: workspace,
      graceMs: 2000,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    });
    let output = '';
    const outEnd = new Promise<void>(r => { proc.stdout?.on('data', (c: Buffer) => { output += c.toString('utf8'); }); proc.stdout?.once('end', () => r()); });
    const [done] = await Promise.all([proc.done, outEnd]);
    expect(done.exitCode).toBe(0);
    expect(output.trim()).toBe('net-blocked');
  }, 20_000);
});
