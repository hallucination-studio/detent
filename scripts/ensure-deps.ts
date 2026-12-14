import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync,
  readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function manifestPaths(projectDir: string) {
  const pkgPath = join(projectDir, 'package.json');
  const lockPath = join(projectDir, 'package-lock.json');
  for (const path of [pkgPath, lockPath]) {
    if (!lstatSync(path).isFile()) throw Error(path + ' must be a regular file');
  }
  return { pkgPath, lockPath };
}

function readInputs(projectDir: string) {
  const { pkgPath, lockPath } = manifestPaths(projectDir);
  // Install exactly the manifest contents used to compute the key.
  const pkg = readFileSync(pkgPath, 'utf8');
  const lock = readFileSync(lockPath, 'utf8');
  const key = createHash('sha256').update(JSON.stringify({
    node: process.versions.node, abi: process.versions.modules,
    platform: process.platform, arch: process.arch, pkg, lock,
  })).digest('hex');
  return { key, pkg, lock };
}

export function computeDepsKey(projectDir: string) {
  return readInputs(projectDir).key;
}

function defaultInstall(cwd: string) {
  execFileSync('npm', ['ci', '--workspaces=false', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd, stdio: 'inherit',
  });
}

function setTreeModes(path: string, frozen: boolean) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) setTreeModes(join(path, name), frozen);
    chmodSync(path, frozen ? 0o555 : 0o700);
  } else if (stat.isFile()) {
    chmodSync(path, frozen ? stat.mode & 0o555 : 0o700);
  }
}

function populate(
  entryDir: string,
  inputs: ReturnType<typeof readInputs>,
  runInstall: (cwd: string) => void,
) {
  const readyFile = join(entryDir, '.ready');
  if (existsSync(readyFile)) return;
  const cacheRoot = dirname(entryDir);
  mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const tmpDir = join(cacheRoot, '.tmp-' + process.pid + '-' + randomUUID());
  mkdirSync(tmpDir, { mode: 0o700 });
  try {
    writeFileSync(join(tmpDir, 'package.json'), inputs.pkg);
    writeFileSync(join(tmpDir, 'package-lock.json'), inputs.lock);
    runInstall(tmpDir);
    const modules = join(tmpDir, 'node_modules');
    // npm can leave node_modules absent when the dependency set is empty.
    mkdirSync(modules, { recursive: true });
    setTreeModes(modules, true);
    writeFileSync(join(tmpDir, '.ready'), inputs.key + '\n', { mode: 0o444 });
    try {
      renameSync(tmpDir, entryDir);
    } catch (error) {
      // A concurrent job may already have published this exact entry.
      if (!existsSync(readyFile)) throw error;
    }
  } finally {
    if (existsSync(tmpDir)) {
      setTreeModes(tmpDir, false);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

function materialize(source: string, target: string) {
  // Only file inodes are shared. Runner cleanup needs writable job directories.
  mkdirSync(target, { recursive: true, mode: 0o755 });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const src = join(source, entry.name), dest = join(target, entry.name);
    if (entry.isDirectory()) {
      materialize(src, dest);
    } else if (entry.isSymbolicLink()) {
      symlinkSync(readlinkSync(src), dest);
    } else if (entry.isFile()) {
      try {
        linkSync(src, dest);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        copyFileSync(src, dest);
        chmodSync(dest, lstatSync(src).mode & 0o555);
      }
    }
  }
}

export function ensureDeps(options: {
  projectDir?: string;
  cacheRoot?: string;
  runInstall?: (cwd: string) => void;
} = {}) {
  const projectDir = options.projectDir ?? process.cwd();
  const inputs = readInputs(projectDir);
  const cacheRoot = options.cacheRoot ?? process.env.DETENT_DEPS_CACHE_DIR ??
    join(process.env.CI_BUILDS_DIR || join(homedir(), '.cache'), '.detent-node-deps');
  const entryDir = join(cacheRoot, inputs.key);
  const cachedModules = join(entryDir, 'node_modules');
  const targetModules = join(projectDir, 'node_modules');
  try {
    populate(entryDir, inputs, options.runInstall ?? defaultInstall);
    if (!lstatSync(cachedModules).isDirectory()) throw Error('Invalid dependency cache directory');
    rmSync(targetModules, { recursive: true, force: true });
    materialize(cachedModules, targetModules);
  } catch (error) {
    if (options.runInstall) throw error;
    manifestPaths(projectDir);
    rmSync(targetModules, { recursive: true, force: true });
    defaultInstall(projectDir);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) ensureDeps();
