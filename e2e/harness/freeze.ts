import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

const shipped = ['storage', 'clearinghouse', 'effects', 'runtime', 'gitlab', 'colleague',
  'executor', 'channels', 'scripts', 'docker', 'dist', 'package.json', 'package-lock.json'];

export function captureKernelFreeze(root = process.cwd()) {
  const files: Record<string, string> = {};
  function visit(path: string) {
    const full = join(root, path);
    const stat = lstatSync(full);
    if (stat.isDirectory()) {
      for (const name of readdirSync(full).sort()) visit(path + '/' + name);
    } else {
      if (!stat.isFile() || /[\r\n]/.test(path)) throw Error('Unexpected kernel entry ' + path);
      files[path] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  }
  shipped.forEach(visit);
  return Object.freeze(files);
}

export function assertKernelUnchanged(baseline: Readonly<Record<string, string>>, root = process.cwd()) {
  const current = captureKernelFreeze(root);
  const modifiedFiles = [...new Set([...Object.keys(baseline), ...Object.keys(current)])]
    .filter(path => baseline[path] !== current[path]).sort();
  if (modifiedFiles.length) throw Error('Kernel changed\n' + modifiedFiles.map(path =>
    path + ' ' + (baseline[path] ?? 'absent') + ' -> ' + (current[path] ?? 'absent')).join('\n'));
  return { addedLoc: 0, deletedLoc: 0, modifiedFiles };
}

function readLock(path: string): { pid?: number; workerPid?: number; startedAt?: string } | undefined {
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    return { pid: record?.pid, workerPid: record?.workerPid, startedAt: record?.startedAt };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}

function alive(pid: number | undefined) {
  if (!pid || !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM') return true;
    if (code === 'ESRCH') return false;
    throw error;
  }
}

function clearAbandonedMarkers(dir: string) {
  let entries: string[];
  try { entries = readdirSync(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(dir, entry);
    const owner = /^owner-(\d+)-/.exec(entry);
    try {
      if (owner ? !alive(Number(owner[1])) : lstatSync(path).mtimeMs < Date.now() - 10_000) unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function withRecoveryLock(lockPath: string, work: () => void) {
  const dir = lockPath + '.recover';
  const tempDir = dir + '.' + process.pid + '.' + randomUUID();
  const marker = 'owner-' + process.pid + '-' + randomUUID();
  const deadline = Date.now() + 2000;
  const delay = new Int32Array(new SharedArrayBuffer(4));
  mkdirSync(tempDir, { mode: 0o700 });
  try {
    writeFileSync(join(tempDir, marker), '', { flag: 'wx', mode: 0o600 });
    for (;;) {
      try {
        // POSIX rename cannot replace a directory containing another owner's marker.
        renameSync(tempDir, dir);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if ((code !== 'ENOTEMPTY' && code !== 'EEXIST') || Date.now() >= deadline) throw error;
        clearAbandonedMarkers(dir);
        Atomics.wait(delay, 0, 0, 10);
      }
    }
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
  try { work(); }
  finally {
    unlinkSync(join(dir, marker));
    try { rmdirSync(dir); }
    catch (error) {
      // Another contender may have replaced the empty directory after our unlink.
      if (!['ENOENT', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
}

export function acquireE2eRunLock(lockPath: string, pid = process.pid) {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const startedAt = new Date().toISOString();
  const owns = (record: ReturnType<typeof readLock>) => record?.pid === pid && record.startedAt === startedAt;
  function publish(workerPid?: number) {
    const tempPath = lockPath + '.tmp.' + pid + '.' + randomUUID();
    try {
      writeFileSync(tempPath, JSON.stringify({ pid, ...(workerPid && { workerPid }), startedAt }),
        { flag: 'wx', mode: 0o600 });
      if (workerPid !== undefined) {
        withRecoveryLock(lockPath, () => {
          if (!owns(readLock(lockPath))) throw Error('E2E run lock ownership lost');
          renameSync(tempPath, lockPath);
        });
        return;
      }
      const tryLink = () => {
        try {
          linkSync(tempPath, lockPath);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
          throw error;
        }
      };
      if (tryLink()) return;
      withRecoveryLock(lockPath, () => {
        // A fresh contender can win the atomic link just after stale removal.
        // Recheck that owner instead of removing its lock or surfacing EEXIST.
        do {
          const current = readLock(lockPath);
          if (current) {
            const livePid = [current.pid, current.workerPid].find(alive);
            if (livePid) throw Error('E2E run lock already held by PID ' + livePid);
            unlinkSync(lockPath);
          }
        } while (!tryLink());
      });
    } finally {
      try { unlinkSync(tempPath); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  publish();
  let released = false;
  function release() {
    if (released) return;
    withRecoveryLock(lockPath, () => {
      if (owns(readLock(lockPath))) unlinkSync(lockPath);
    });
    released = true;
  }
  release.setWorkerPid = (workerPid: number) => {
    if (released || !Number.isSafeInteger(workerPid) || workerPid < 1 || workerPid > 0x7fffffff)
      throw Error('Invalid E2E worker PID or released lock');
    publish(workerPid);
  };
  return release;
}

export function stageIsolatedKernel(sourceRoot: string, snapshotRoot: string): void {
  mkdirSync(dirname(snapshotRoot), { recursive: true, mode: 0o700 });
  const parent = realpathSync(dirname(snapshotRoot));
  for (const temp of ['/tmp', tmpdir()]) {
    const root = realpathSync(temp);
    if (parent === root || parent.startsWith(root + sep)) throw Error('E2E snapshots must be outside temporary directories');
  }
  mkdirSync(snapshotRoot, { mode: 0o700 });
  const copy = (name: string) => cpSync(join(sourceRoot, name), join(snapshotRoot, name),
    { recursive: true, verbatimSymlinks: true });
  for (const name of [...shipped, 'e2e', 'tsconfig.json', 'tsconfig.build.json']) copy(name);
  for (const name of ['.env', 'e2e/.env.e2e']) {
    if (!existsSync(join(sourceRoot, name))) continue;
    if (name === '.env') copy(name);
    const path = join(snapshotRoot, name);
    if (!lstatSync(path).isFile()) throw Error('Unexpected environment file ' + name);
    chmodSync(path, 0o600);
  }
  const dependencies = join(snapshotRoot, 'node_modules');
  let flags: string[] | undefined;
  if (process.platform === 'darwin') flags = ['-cR'];
  else if (process.platform === 'linux') flags = ['--reflink=auto', '-a'];
  if (flags) {
    try { execFileSync('cp', [...flags, join(sourceRoot, 'node_modules'), dependencies], { stdio: 'ignore' }); }
    catch {
      // Filesystems without clone support still need an independent dependency tree.
      copy('node_modules');
    }
  } else copy('node_modules');

  const root = realpathSync(snapshotRoot);
  function checkLink(path: string) {
    const target = realpathSync(path);
    if (target !== root && !target.startsWith(root + sep)) throw Error('Dependency symlink escapes E2E snapshot: ' + path);
  }
  function inspect(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) checkLink(path);
      else if (entry.isDirectory()) inspect(path);
    }
  }
  if (lstatSync(dependencies).isSymbolicLink()) checkLink(dependencies);
  inspect(dependencies);
}
