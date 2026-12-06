import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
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
export function startCasePod(image: string, env: Record<string, string>, groupPath?: string) {
  const name = 'detent-case-' + randomUUID();
  // Hide the installed CLI and its bundled native binary inside this disposable Pod.
  // A review request then fails before starting OCR or contacting its provider.
  const disableOcr = process.env.E2E_DISABLE_OCR === '1';
  const ocrMount = disableOcr
    ? ['--tmpfs', '/usr/local/lib/node_modules/@alibaba-group/open-code-review:ro,noexec,nosuid,size=64k'] : [];
  const keys = Object.keys(env).filter(key => !(disableOcr && key === 'OCR_API_KEY'));
  const child = spawn('docker', ['run', '--init', '--name', name, '--network', 'host',
    '--user', 'node', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--security-opt', 'seccomp=unconfined', '--security-opt', 'apparmor=unconfined', '--security-opt', 'systempaths=unconfined',
    ...(groupPath ? ['--label', 'detent.e2e.group=' + groupPath] : []),
    ...ocrMount, ...keys.flatMap(k => ['-e', k]), image], {
    env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  let failure: Error | undefined;
  child.on('error', error => { failure = error; });
  const check = () => {
    if (failure) throw failure;
    if (child.exitCode !== null || child.signalCode) throw Error(name + ' exited (' + (child.signalCode ?? child.exitCode) + ')');
  };
  return { child, check, async stop(crash = false) {
    if (crash) check();
    const args = crash ? ['kill', '--signal', 'KILL', name] : ['stop', '--time', '10', name];
    await run('docker', args, { timeout: 30000 });
    const result = await run('docker', ['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', name], { timeout: 10000 });
    const [status, code] = result.stdout.trim().split(' ');
    assert.equal(status, 'exited', 'Case Pod descendants may still be running');
    if (crash) assert.equal(code, '137', 'Pod did not die from the injected SIGKILL');
    await exited;
    await run('docker', ['rm', name], { timeout: 15000 });
    return code === '0';
  } };
}
