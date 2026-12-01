import { spawn } from 'node:child_process';
import { logError } from '../gitlab/redact.js';

type Exec = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) =>
  Promise<{ code: number | null; stdout: string; stderr: string }>;

export const runBoundedProcess: Exec = (command, args, { cwd, env, signal }) => new Promise((resolve, reject) => {
  signal.throwIfAborted();
  // Shells and CLI wrappers launch child processes. Stop the entire group on timeout or overflow.
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let failure: Error | undefined;
  function stop(error: Error) {
    if (failure) return;
    failure = error;
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') logError('subprocess-stop', cause);
      }
    }
  }
  function capture(stream: NodeJS.ReadableStream, limit: number, name: string) {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer) => {
      if (failure) return;
      size += chunk.length;
      if (size > limit) stop(new Error(name + ' exceeded byte limit'));
      else chunks.push(chunk);
    });
    return chunks;
  }
  const stdout = capture(child.stdout, 4 * 1024 * 1024, 'stdout');
  const stderr = capture(child.stderr, 64 * 1024, 'stderr');
  const abort = () => stop(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  child.once('error', reject);
  child.once('close', code => {
    signal.removeEventListener('abort', abort);
    if (failure) reject(failure);
    else resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() });
  });
});
