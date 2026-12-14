import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { computeDepsKey, ensureDeps } from '../ensure-deps.js';

vi.mock(import('node:fs'), async (original) => {
  const fs = await original();
  return { ...fs, linkSync: vi.fn(fs.linkSync) };
});

let root: string, projectDir: string, cacheRoot: string, target: string;
const manifest = 'package.json', lock = 'package-lock.json';
const modes = (path: string) => lstatSync(path).mode & 0o777;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'detent-deps-'));
  projectDir = join(root, 'project');
  cacheRoot = join(root, 'cache');
  target = join(projectDir, 'node_modules');
  mkdirSync(projectDir);
  writeFileSync(join(projectDir, manifest), '{"name":"fixture","private":true}');
  writeFileSync(join(projectDir, lock), '{"lockfileVersion":3}');
});

afterEach(() => {
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
  }
  rmSync(root, { recursive: true, force: true });
});

function install(cwd: string) {
  const modules = join(cwd, 'node_modules');
  mkdirSync(join(modules, '.bin'), { recursive: true });
  mkdirSync(join(modules, 'tool'));
  writeFileSync(join(modules, 'tool', 'data'), 'original', { mode: 0o644 });
  writeFileSync(join(modules, 'tool', 'cli'), '#!/usr/bin/env node\n', { mode: 0o755 });
  symlinkSync('../tool/cli', join(modules, '.bin', 'tool'));
}

it('publishes a frozen tree once and relinks it into cleanable job directories', () => {
  const key = computeDepsKey(projectDir);
  const entry = join(cacheRoot, key);
  const cached = join(entry, 'node_modules');
  const runInstall = vi.fn((cwd: string) => {
    expect(cwd).toMatch(new RegExp('/\\.tmp-' + process.pid + '-[^/]+$'));
    expect(modes(cwd)).toBe(0o700);
    for (const file of [manifest, lock])
      expect(readFileSync(join(cwd, file))).toEqual(readFileSync(join(projectDir, file)));
    install(cwd);
  });
  const options = { projectDir, cacheRoot, runInstall };
  mkdirSync(target);
  writeFileSync(join(target, 'stale'), 'old');
  ensureDeps(options);
  expect(runInstall).toHaveBeenCalledTimes(1);
  expect(existsSync(join(target, 'stale'))).toBe(false);
  expect(modes(cacheRoot)).toBe(0o700);
  expect(readFileSync(join(entry, '.ready'), 'utf8')).toBe(key + '\n');
  expect(modes(join(entry, '.ready'))).toBe(0o444);
  for (const dir of ['', 'tool', '.bin']) {
    expect(modes(join(cached, dir))).toBe(0o555);
    expect(modes(join(target, dir))).toBe(0o755);
  }
  expect(readlinkSync(join(target, '.bin', 'tool'))).toBe('../tool/cli');
  for (const [name, mode] of [['data', 0o444], ['cli', 0o555]] as const) {
    const src = join(cached, 'tool', name), dest = join(target, 'tool', name);
    expect(modes(src)).toBe(mode);
    expect(lstatSync(dest).ino).toBe(lstatSync(src).ino);
    expect(modes(dest) & 0o222).toBe(0);
  }

  rmSync(target, { recursive: true, force: true });
  expect(readFileSync(join(cached, 'tool/data'), 'utf8')).toBe('original');
  ensureDeps(options);
  expect(runInstall).toHaveBeenCalledTimes(1);
  expect(readFileSync(join(target, 'tool/data'), 'utf8')).toBe('original');
  expect(lstatSync(join(cached, 'tool/data')).nlink).toBe(2);
});

it('denies in-place writes by an unprivileged job', () => {
  ensureDeps({ projectDir, cacheRoot, runInstall: install });
  // Container CI may start as root, which can bypass POSIX write bits.
  execFileSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    if (process.getuid() === 0) process.setuid(65534);
    require('node:assert').throws(() => fs.writeFileSync('data', 'changed'), { code: /^(EACCES|EPERM)$/ });
  `], { cwd: join(target, 'tool') });
  expect(readFileSync(join(target, 'tool/data'), 'utf8')).toBe('original');
});

it.each([manifest, lock])('keys the installation on the exact contents of %s', (file) => {
  const runInstall = vi.fn(install);
  const first = computeDepsKey(projectDir);
  ensureDeps({ projectDir, cacheRoot, runInstall });
  const path = join(projectDir, file);
  writeFileSync(path, readFileSync(path, 'utf8') + '\n');
  const second = computeDepsKey(projectDir);
  expect(second).not.toBe(first);
  ensureDeps({ projectDir, cacheRoot, runInstall });
  expect(runInstall).toHaveBeenCalledTimes(2);
  expect(readdirSync(cacheRoot).sort()).toEqual([first, second].sort());
});

it.each([manifest, lock])('rejects missing and symlinked %s before cache access or fallback', (file) => {
  const path = join(projectDir, file);
  const original = join(root, file);
  writeFileSync(original, readFileSync(path));
  rmSync(path);
  mkdirSync(target);
  expect(() => ensureDeps({ projectDir, cacheRoot })).toThrow(/ENOENT/);
  symlinkSync(original, path);
  expect(() => computeDepsKey(projectDir)).toThrow(/regular file/);
  expect(() => ensureDeps({ projectDir, cacheRoot })).toThrow(/regular file/);
  expect(existsSync(cacheRoot)).toBe(false);
  expect(existsSync(target)).toBe(true);
});

it('uses the concurrent winner and removes the losing frozen tree', () => {
  ensureDeps({ projectDir, cacheRoot, runInstall(cwd) {
    install(cwd);
    writeFileSync(join(cwd, 'node_modules/tool/data'), 'loser');
    ensureDeps({ projectDir, cacheRoot, runInstall: install });
  } });
  expect(readdirSync(cacheRoot)).toEqual([computeDepsKey(projectDir)]);
  expect(readFileSync(join(target, 'tool/data'), 'utf8')).toBe('original');
  expect(modes(join(target, 'tool/cli'))).toBe(0o555);
});

it('cleans up and propagates failed installs and failed publication without a ready winner', () => {
  const runInstall = () => { throw Error('install failed'); };
  expect(() => ensureDeps({ projectDir, cacheRoot, runInstall })).toThrow('install failed');
  expect(readdirSync(cacheRoot)).toEqual([]);
  const key = computeDepsKey(projectDir);
  mkdirSync(join(cacheRoot, key, 'incomplete'), { recursive: true });
  expect(() => ensureDeps({ projectDir, cacheRoot, runInstall: install })).toThrow(/ENOTEMPTY|EEXIST/);
  expect(readdirSync(cacheRoot)).toEqual([key]);
  expect(existsSync(target)).toBe(false);
});

it('copies across devices with frozen modes and propagates other link errors', () => {
  const options = { projectDir, cacheRoot, runInstall: install };
  const fail = (code: string) => () => { throw Object.assign(Error(code), { code }); };
  vi.mocked(linkSync).mockImplementationOnce(fail('EXDEV')).mockImplementationOnce(fail('EXDEV'));
  ensureDeps(options);
  for (const file of ['tool/cli', 'tool/data']) {
    const src = join(cacheRoot, computeDepsKey(projectDir), 'node_modules', file);
    const dest = join(target, file);
    expect(lstatSync(dest).ino).not.toBe(lstatSync(src).ino);
    expect(modes(dest)).toBe(modes(src));
    expect(readFileSync(dest)).toEqual(readFileSync(src));
  }
  vi.mocked(linkSync).mockImplementationOnce(fail('EIO'));
  expect(() => ensureDeps(options)).toThrow('EIO');
});

it.each(['cache', 'fallback'])('runs natively with offline npm and no loader (%s)', (mode) => {
  const dep = join(root, 'local');
  mkdirSync(dep);
  writeFileSync(join(dep, manifest), '{"name":"local","version":"1.0.0"}');
  const resolved = 'file:' + dep;
  const pkg = { name: 'fixture', private: true, workspaces: ['bot'], dependencies: { local: resolved } };
  writeFileSync(join(projectDir, manifest), JSON.stringify(pkg));
  writeFileSync(join(projectDir, lock), JSON.stringify({
    lockfileVersion: 3, packages: { '': pkg, 'node_modules/local': { version: '1.0.0', resolved } },
  }));
  if (mode === 'fallback') writeFileSync(cacheRoot, 'not a directory');
  execFileSync(process.execPath, [resolve('scripts/ensure-deps.ts')], {
    cwd: projectDir,
    env: {
      PATH: process.env.PATH, HOME: root, npm_config_offline: 'true', npm_config_install_links: 'true',
      CI_BUILDS_DIR: root, DETENT_DEPS_CACHE_DIR: mode === 'fallback' ? cacheRoot : undefined,
    },
  });
  const installed = join(target, 'local', manifest);
  expect(readFileSync(installed)).toEqual(readFileSync(join(dep, manifest)));
  const ready = join(root, '.detent-node-deps', computeDepsKey(projectDir), '.ready');
  expect(existsSync(ready)).toBe(mode === 'cache');
});
