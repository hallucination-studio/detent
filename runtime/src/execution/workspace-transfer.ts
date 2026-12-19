import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import { ExecutionError } from './types.js';

export interface WorkspaceTransferBegin {
  type: 'BEGIN';
  leaseId: string;
  repositoryId: string;
  baseSha: string;
  rootTreeId: string;
  objectFormat: 'sha1' | 'sha256';
  transferId: string;
  fileCount: number;
}

export interface WorkspaceTransferEnd {
  type: 'END';
  transferId: string;
  bytes: number;
  digest: string;
}

export interface WorkspaceTransferBudgets {
  maxBytes?: number;
  maxFiles?: number;
  timeoutMs?: number;
}

export interface WorkspaceTransferResult {
  begin: WorkspaceTransferBegin;
  end: WorkspaceTransferEnd;
}

const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_FILES = 50_000;
const DEFAULT_TIMEOUT_MS = 60_000;

const SAFE_GIT_ENV: NodeJS.ProcessEnv = {
  PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
};

const SHA_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

function gitRead(repoDir: string, args: string[], timeoutMs: number): string {
  return execFileSync(
    'git',
    ['--no-optional-locks', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: repoDir, env: SAFE_GIT_ENV, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
  ).trim();
}

/**
 * Enumerate strictly the pinned commit, its root tree, and recursive tree/blob objects.
 * Never includes unauthorized parent commit history, refs, config, hooks, or credentials.
 */
export function enumeratePinnedCommitObjects(
  mirrorDir: string,
  baseSha: string,
  budgets: WorkspaceTransferBudgets = {},
): { baseSha: string; rootTreeId: string; objectFormat: 'sha1' | 'sha256'; objects: string[]; fileCount: number } {
  if (!SHA_RE.test(baseSha)) {
    throw new ExecutionError('INVALID_BASE_SHA', `Invalid commit SHA: ${baseSha}`);
  }
  const timeoutMs = budgets.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxFiles = budgets.maxFiles ?? DEFAULT_MAX_FILES;

  const type = gitRead(mirrorDir, ['cat-file', '-t', baseSha], timeoutMs);
  if (type !== 'commit') {
    throw new ExecutionError('INVALID_BASE_SHA', `Object ${baseSha} is ${type}, expected commit`);
  }
  const rootTreeId = gitRead(mirrorDir, ['rev-parse', '--verify', `${baseSha}^{tree}`], timeoutMs);
  const objectFormat = baseSha.length === 64 ? 'sha256' : 'sha1';

  // List only tree and blob objects reachable from the root tree (zero parent commits).
  const treeLines = gitRead(mirrorDir, ['ls-tree', '-r', '-t', '--full-tree', rootTreeId], timeoutMs)
    .split('\n')
    .filter(Boolean);

  const objectSet = new Set<string>([baseSha, rootTreeId]);
  let fileCount = 0;
  for (const line of treeLines) {
    const match = /^\d+\s+(blob|tree|commit)\s+([0-9a-f]{40,64})\t/.exec(line);
    if (!match) continue;
    const objType = match[1];
    const objId = match[2]!;
    if (objType === 'commit') {
      // Submodule gitlink — do not traverse into unapproved submodule objects.
      continue;
    }
    objectSet.add(objId);
    if (objType === 'blob') {
      fileCount++;
      if (fileCount > maxFiles) {
        throw new ExecutionError('TRANSFER_FILE_LIMIT', `Repository exceeds maxFiles budget ${maxFiles}`);
      }
    }
  }
  return { baseSha, rootTreeId, objectFormat, objects: [...objectSet], fileCount };
}

/**
 * Stream a bounded Git Pack for strictly the pinned commit + its tree/blob objects
 * into a sink callback (`onBegin` -> `onChunk*` -> `onEnd`), never buffering the full pack in memory.
 */
export async function exportPinnedGitPack(options: {
  mirrorDir: string;
  leaseId: string;
  repositoryId: string;
  baseSha: string;
  budgets?: WorkspaceTransferBudgets;
  onBegin: (frame: WorkspaceTransferBegin) => Promise<void> | void;
  onChunk: (chunk: Buffer) => Promise<void> | void;
  onEnd: (frame: WorkspaceTransferEnd) => Promise<void> | void;
  signal?: AbortSignal;
}): Promise<WorkspaceTransferResult> {
  const maxBytes = options.budgets?.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.budgets?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const info = enumeratePinnedCommitObjects(options.mirrorDir, options.baseSha, options.budgets);
  const transferId = randomUUID();

  const begin: WorkspaceTransferBegin = {
    type: 'BEGIN',
    leaseId: options.leaseId,
    repositoryId: options.repositoryId,
    baseSha: info.baseSha,
    rootTreeId: info.rootTreeId,
    objectFormat: info.objectFormat,
    transferId,
    fileCount: info.fileCount,
  };
  await options.onBegin(begin);

  const pack = spawn(
    'git',
    ['--no-optional-locks', 'pack-objects', '--stdout', '--non-empty', '-q'],
    { cwd: options.mirrorDir, env: SAFE_GIT_ENV, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stderr = '';
  pack.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-2048); });

  const abortHandler = (): void => { pack.kill('SIGKILL'); };
  options.signal?.addEventListener('abort', abortHandler, { once: true });
  const timer = setTimeout(() => { pack.kill('SIGKILL'); }, timeoutMs);
  timer.unref?.();

  const hash = createHash('sha256');
  let bytes = 0;
  try {
    // Feed object IDs asynchronously to avoid pipe deadlock on large repos.
    const writeIds = (async (stdin: Writable) => {
      for (const id of info.objects) {
        if (!stdin.write(id + '\n')) {
          await new Promise<void>(r => stdin.once('drain', () => r()));
        }
      }
      stdin.end();
    })(pack.stdin);

    for await (const raw of pack.stdout) {
      options.signal?.throwIfAborted();
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      bytes += chunk.length;
      if (bytes > maxBytes) {
        pack.kill('SIGKILL');
        throw new ExecutionError('TRANSFER_SIZE_LIMIT', `Git pack exceeded maxBytes budget ${maxBytes}`);
      }
      hash.update(chunk);
      await options.onChunk(chunk);
    }
    await writeIds;
    const code = await new Promise<number | null>(resolve => {
      if (pack.exitCode !== null) resolve(pack.exitCode);
      else pack.once('close', resolve);
    });
    if (code !== 0) {
      throw new ExecutionError('TRANSFER_PACK_FAILED', `git pack-objects exited ${code}: ${stderr.trim()}`);
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abortHandler);
  }

  const end: WorkspaceTransferEnd = {
    type: 'END',
    transferId,
    bytes,
    digest: hash.digest('hex'),
  };
  await options.onEnd(end);
  return { begin, end };
}
