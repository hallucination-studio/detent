import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { ExecutionError } from '../execution/types.js';
import type { WorkspaceTransferBegin, WorkspaceTransferBudgets, WorkspaceTransferEnd } from '../execution/workspace-transfer.js';

const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

const SAFE_GIT_ENV: NodeJS.ProcessEnv = {
  PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
};

function runSafeGit(cwd: string, args: string[], timeoutMs: number): string {
  return execFileSync(
    'git',
    [
      '--no-optional-locks',
      '--no-replace-objects',
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.fsmonitor=false',
      '-c', 'credential.helper=',
      '-c', 'filter.lfs.smudge=',
      '-c', 'filter.lfs.process=',
      ...args,
    ],
    { cwd, env: SAFE_GIT_ENV, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
  ).trim();
}

/**
 * Zone 3 receiver for bounded Git Pack workspace import.
 * Restores a shallow detached HEAD at begin.baseSha with hooks, external config,
 * credential helpers, and unapproved filters disabled.
 */
export async function importPinnedGitPack(options: {
  targetDir: string;
  begin: WorkspaceTransferBegin;
  stream: Readable;
  endPromise: Promise<WorkspaceTransferEnd>;
  budgets?: WorkspaceTransferBudgets;
}): Promise<{ head: string; tree: string; bytes: number; digest: string }> {
  const maxBytes = options.budgets?.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.budgets?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { begin, targetDir } = options;

  if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(begin.baseSha)) {
    throw new ExecutionError('INVALID_BASE_SHA', 'Invalid BEGIN baseSha');
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });

  const initArgs = ['init', '-q', ...(begin.objectFormat === 'sha256' ? ['--object-format=sha256'] : [])];
  runSafeGit(targetDir, initArgs, timeoutMs);
  // Lock down repo config immediately after init.
  runSafeGit(targetDir, ['config', 'core.hooksPath', '/dev/null'], timeoutMs);
  runSafeGit(targetDir, ['config', 'core.fsmonitor', 'false'], timeoutMs);
  runSafeGit(targetDir, ['config', 'credential.helper', ''], timeoutMs);
  runSafeGit(targetDir, ['config', 'core.symlinks', 'true'], timeoutMs);

  const indexPack = spawn(
    'git',
    ['--no-optional-locks', 'index-pack', '--stdin', '--fix-thin'],
    { cwd: targetDir, env: SAFE_GIT_ENV, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stderr = '';
  indexPack.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-2048); });
  indexPack.stdout.resume();

  const hash = createHash('sha256');
  let bytes = 0;
  try {
    for await (const raw of options.stream) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      bytes += chunk.length;
      if (bytes > maxBytes) {
        indexPack.kill('SIGKILL');
        throw new ExecutionError('TRANSFER_SIZE_LIMIT', `Imported pack exceeded maxBytes budget ${maxBytes}`);
      }
      hash.update(chunk);
      if (!indexPack.stdin.write(chunk)) {
        await new Promise<void>(r => indexPack.stdin.once('drain', () => r()));
      }
    }
    indexPack.stdin.end();
    const code = await new Promise<number | null>(resolve => {
      if (indexPack.exitCode !== null) resolve(indexPack.exitCode);
      else indexPack.once('close', resolve);
    });
    if (code !== 0) {
      throw new ExecutionError('TRANSFER_INDEX_FAILED', `git index-pack exited ${code}: ${stderr.trim()}`);
    }

    const digest = hash.digest('hex');
    const end = await options.endPromise;
    if (end.transferId !== begin.transferId || end.bytes !== bytes || end.digest !== digest) {
      throw new ExecutionError('TRANSFER_DIGEST_MISMATCH', 'Git pack END frame did not match received bytes/digest');
    }

    // Mark baseSha as a shallow boundary so git log/status never complains about excluded parent commits.
    writeFileSync(join(targetDir, '.git', 'shallow'), begin.baseSha + '\n', { mode: 0o600 });

    const head = runSafeGit(targetDir, ['rev-parse', '--verify', `${begin.baseSha}^{commit}`], timeoutMs);
    const tree = runSafeGit(targetDir, ['rev-parse', '--verify', `${begin.baseSha}^{tree}`], timeoutMs);
    if (head !== begin.baseSha || tree !== begin.rootTreeId) {
      throw new ExecutionError('TRANSFER_DIGEST_MISMATCH', 'Imported commit/tree did not match BEGIN manifest');
    }
    runSafeGit(targetDir, ['checkout', '--detach', '--force', begin.baseSha], timeoutMs);
    return { head, tree, bytes, digest };
  } catch (error) {
    rmSync(join(targetDir, '.git'), { recursive: true, force: true });
    throw error;
  }
}
