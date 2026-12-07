import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));

export async function reserveCasePort() {
  const url = process.env.E2E_DETENT_PUBLIC_URL;
  const fixed = Number(process.env.E2E_POD_PORT ?? (url && new URL(url).port) ?? 0);
  for (let attempt = 1; ; attempt++) {
    // Keep test listeners away from the ephemeral source ports of the host-networked Linux VM.
    const port = fixed || randomInt(20000, 30000);
    const server = createServer(socket => socket.destroy());
    try {
      server.listen(port, '0.0.0.0');
      await once(server, 'listening');
    } catch (error) {
      if (fixed || attempt >= 20 || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      continue;
    }
    const close = () => new Promise<void>((resolve, reject) => {
      if (!server.listening) return resolve();
      server.close(error => error ? reject(error) : resolve());
    });
    return { port, close };
  }
}

export async function buildCaseImage(image: string, signal: AbortSignal) {
  await run('docker', ['build', '-t', image, '-f', 'Dockerfile', '.'], { cwd: root, signal, timeout: 900000, maxBuffer: 16 * 1024 * 1024 });
}

// The container PID namespace covers Git, shell, SSH, OCR and SDK helpers even when they create process groups.
export function startCasePod(image: string, env: Record<string, string>, signal: AbortSignal, groupPath?: string) {
  const name = 'detent-case-' + randomUUID();
  // Hide the installed CLI and its bundled native binary inside this disposable Pod.
  // A review request then fails before starting OCR or contacting its provider.
  const disableOcr = process.env.E2E_DISABLE_OCR === '1';
  const ocrMount = disableOcr
    ? ['--tmpfs', '/usr/local/lib/node_modules/@alibaba-group/open-code-review:ro,noexec,nosuid,size=64k'] : [];
  const keys = Object.keys(env).filter(key => !(disableOcr && key === 'OCR_API_KEY'));
  const createArgs = ['create', '--init', '--name', name, '--network', 'host',
    '--user', 'node', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--security-opt', 'seccomp=unconfined', '--security-opt', 'apparmor=unconfined', '--security-opt', 'systempaths=unconfined',
    ...(groupPath ? ['--label', 'detent.e2e.group=' + groupPath] : []),
    ...ocrMount, ...keys.flatMap(k => ['-e', k]), image];
  let child: ChildProcessByStdio<null, Readable, Readable> | undefined;
  let exited: Promise<void> | undefined;
  let failure: Error | undefined;
  let stopping: Promise<boolean> | undefined;
  let attempted = false;

  async function start() {
    signal.throwIfAborted();
    attempted = true;
    // Let Docker acknowledge creation even if the case is canceled while it is registering the name.
    await run('docker', createArgs, { env: { ...process.env, ...env } });
    signal.throwIfAborted();
    if (stopping) throw Error('Pod stopped during creation');
    child = spawn('docker', ['start', '-a', name], { stdio: ['ignore', 'pipe', 'pipe'] });
    exited = new Promise<void>(resolve => child!.once('close', () => resolve()));
    child.on('error', error => { failure = error; });
    return child;
  }
  const started = start();
  const check = () => {
    if (failure) throw failure;
    if (child && (child.exitCode !== null || child.signalCode)) throw Error(name + ' exited (' + (child.signalCode ?? child.exitCode) + ')');
  };
  function missing(error: unknown) {
    return error instanceof Error && 'stderr' in error && /No such (?:container|object):/i.test(String(error.stderr));
  }
  async function remove() {
    try { await run('docker', ['rm', '-f', name], { timeout: 15000 }); }
    catch (error) { if (!missing(error)) throw error; }
    try { await run('docker', ['inspect', '--type', 'container', name], { timeout: 10000 }); }
    catch (error) { if (missing(error)) return; throw error; }
    throw Error('Container still exists after removal: ' + name);
  }
  async function stop(crash: boolean) {
    // A failed create can leave a registered name. Only skip removal if create was never issued.
    await started.catch(() => undefined);
    if (!attempted) return false;
    try {
      if (!child) return false;
      if (crash) check();
      const args = crash ? ['kill', '--signal', 'KILL', name] : ['stop', '--time', '10', name];
      try {
        await run('docker', args, { timeout: 30000 });
        const result = await run('docker', ['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', name], { timeout: 10000 });
        const [status, code] = result.stdout.trim().split(' ');
        if (!crash && status === 'created') return false;
        assert.equal(status, 'exited', 'Case Pod descendants may still be running');
        if (crash) assert.equal(code, '137', 'Pod did not die from the injected SIGKILL');
        await exited;
        return code === '0';
      } catch (error) {
        if (!missing(error) || crash) throw error;
        return false;
      }
    } finally {
      if (child && child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await exited;
      await remove();
    }
  }
  return { started, check, stop(crash = false) {
    stopping ??= stop(crash).catch(error => { stopping = undefined; throw error; });
    return stopping;
  } };
}
