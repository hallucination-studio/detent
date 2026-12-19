import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import sdk from '@deepseek-ai/dsh-sdk-client/package.json' with { type: 'json' };
import { afterEach, beforeEach, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildLinuxContainerArgs, LinuxContainerIsolationDriver, selectIsolationDriver } from '../src/index.js';

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'isolation-'))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function fixture() {
  function directory(name: string) {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  }
  function input(name: string) {
    const path = join(root, name);
    writeFileSync(path, '');
    return path;
  }
  return {
    workspace: directory('workspace'), sessionHome: directory('home'), tmpDir: directory('tmp'),
    patches: [input('patch.yml')], instructions: input('AGENTS.md'), skillsDir: directory('skills'),
    readonlyPaths: [input('snapshot')], caCerts: [input('ca.pem')],
  };
}

it('bounds rootless containers and mounts only the three private directories writable', () => {
  const spec = fixture();
  const args = buildLinuxContainerArgs(spec);
  expect(args.at(-1)).toBe('detent-dsh:' + sdk.version);
  expect(args).toEqual(expect.arrayContaining(['--rm', '--read-only', '--user', '0:0', '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true', '--network=none', '--pids-limit=256', '--memory=2g', '--cpus=2']));
  const mounts = args.filter(s => s.startsWith('type=bind,'));
  expect(mounts.filter(m => !m.endsWith(',readonly'))).toHaveLength(3);
  for (const path of [...spec.readonlyPaths, ...spec.patches, spec.instructions, spec.skillsDir, ...spec.caCerts])
    expect(mounts.some(m => m.includes('src=' + path + ',') && m.endsWith(',readonly'))).toBe(true);
  expect(mounts.every(m => m.includes('bind-recursive=disabled'))).toBe(true);
});

it('rejects path aliases, mount injection, broad networks and unsupported platforms', () => {
  const spec = fixture();
  const alias = join(root, 'alias');
  mkdirSync(join(root, '.git'));
  symlinkSync(join(root, '.git'), alias);
  for (const path of ['/', '/a/..', join(root, '.git'), join(root, '.git/config'), alias, '/tmp/,src=/'])
    expect(() => buildLinuxContainerArgs({ ...spec, readonlyPaths: [path] })).toThrow('UNSAFE_MOUNT');
  for (const proxyNetwork of ['host', 'bridge', 'default', 'net --privileged'])
    expect(() => buildLinuxContainerArgs(spec, { proxyNetwork })).toThrow('UNSAFE_CONTAINER_CONFIG');
  expect(() => selectIsolationDriver('win32')).toThrow('UNSUPPORTED_ISOLATION_PLATFORM');
  expect(() => selectIsolationDriver('darwin', { DETENT_ISOLATION_DRIVER: 'worker-pool' })).toThrow('WORKER_POOL_DISABLED');
  expect(() => selectIsolationDriver('linux', { DETENT_ISOLATION_DRIVER: 'worker-pool' })).toThrow('WORKER_POOL_DISABLED');
  expect(() => selectIsolationDriver('darwin', { DETENT_ISOLATION_DRIVER: 'unknown-driver' })).toThrow('UNSUPPORTED_ISOLATION_DRIVER');
  expect(() => selectIsolationDriver('darwin', { DETENT_ISOLATION_DRIVER: 'linux' })).toThrow('UNSUPPORTED_ISOLATION_DRIVER');
});

it.each(['darwin', 'linux'] as const)('prepares and cleans an isolated %s launcher with a bounded local shell', platform => {
  const spec = fixture();
  const dockerBin = join(root, 'docker');
  writeFileSync(dockerBin, '#!/bin/sh\necho "name=rootless"\n', { mode: 0o700 });
  const driver = selectIsolationDriver(platform, { DETENT_LINUX_DOCKER_BIN: dockerBin });
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    // Inspect both generated launchers without requiring a running Docker daemon.
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    const launch = driver.prepareLaunch(spec);
    try {
      expect(launch.dshBin.startsWith(root + '/')).toBe(false);
      const shell = join(dirname(launch.dshBin), 'scrubbed-shell.mjs');
      expect(statSync(shell).mode & 0o777).toBe(0o400);
      const source = readFileSync(shell, 'utf8');
      expect(source).toContain('@deepseek-ai/dsh-bash-local');
      expect(source).toContain('extends LocalBashExecutor');
      expect(parse(readFileSync(launch.extraPatches[0], 'utf8'))).toEqual([
        { id: 'bash-sandbox', disabled: true },
        { insert: [{ id: 'lab-bash', name: shell,
          config: { timeoutMs: 30_000, maxTimeoutMs: 600_000 } }] },
      ]);
      const wrapper = readFileSync(launch.dshBin, 'utf8');
      expect(wrapper).toContain(dirname(shell));
      const terms = platform === 'darwin'
        ? ['/usr/bin/sandbox-exec', '/private/var/db/dyld', '/private/preboot', '/private/var/db/timezone',
          '(deny process-info* (target others))', '(deny file-write*', resolve('node_modules'), resolve('package.json')]
        : [dockerBin, '/docker.sock', '--network=none', '--cap-drop=ALL'];
      for (const term of [...terms, spec.readonlyPaths[0], spec.skillsDir]) expect(wrapper).toContain(term);
    } finally { launch.cleanup(); }
    expect(existsSync(dirname(launch.dshBin))).toBe(false);
    if (platform === 'linux') {
      const internal = new LinuxContainerIsolationDriver({ dockerBin, proxyNetwork: 'private' });
      expect(() => internal.prepareLaunch(spec)).toThrow('PROXY_NETWORK_REQUIRED');
      writeFileSync(dockerBin, '#!/bin/sh\necho "name=other"\n');
      expect(() => driver.prepareLaunch(spec)).toThrow('ROOTLESS_DOCKER_REQUIRED');
    }
  } finally { Object.defineProperty(process, 'platform', descriptor); }
});
