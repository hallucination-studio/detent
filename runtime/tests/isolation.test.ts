import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import sdk from '@deepseek-ai/dsh-sdk-client/package.json' with { type: 'json' };
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { assertAllowedLabImage, buildLinuxContainerArgs, LinuxContainerIsolationDriver, selectIsolationDriver } from '../src/index.js';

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

it('enforces DETENT_ALLOWED_LAB_IMAGES prefix/digest allowlist, preserves image PATH, and relays artifactProxySocket strictly under --network=none', async () => {
  expect(assertAllowedLabImage('registry.internal/detent/go-lab:1.24', 'registry.internal/detent/,detent-dsh')).toBe('registry.internal/detent/go-lab:1.24');
  expect(assertAllowedLabImage('detent-dsh:0.3.0-rc.4', 'detent-dsh')).toBe('detent-dsh:0.3.0-rc.4');
  const digest = 'sha256:' + 'a'.repeat(64);
  expect(assertAllowedLabImage(`registry.internal/app@${digest}`, digest)).toBe(`registry.internal/app@${digest}`);
  expect(() => assertAllowedLabImage('detent-dsh-evil:1', 'detent-dsh')).toThrow('LAB_IMAGE_NOT_ALLOWED');
  expect(() => assertAllowedLabImage('registry.internal/detent-evil/x:1', 'registry.internal/detent/')).toThrow('LAB_IMAGE_NOT_ALLOWED');
  expect(() => assertAllowedLabImage('detent-dsh:1', '')).toThrow('LAB_IMAGE_NOT_ALLOWED');

  const spec = fixture();
  expect(() => buildLinuxContainerArgs({ ...spec, labImage: 'evil/image:1' }, { allowedLabImages: ['registry.internal/detent/'] }))
    .toThrow('LAB_IMAGE_NOT_ALLOWED');
  const args = buildLinuxContainerArgs({ ...spec, labImage: 'registry.internal/detent/go:1' }, { allowedLabImages: ['registry.internal/detent/'] });
  expect(args).not.toContain('PATH');
  expect(args.at(-1)).toBe('registry.internal/detent/go:1');

  const badFile = join(root, 'not-a-socket');
  writeFileSync(badFile, 'x');
  expect(() => buildLinuxContainerArgs({ ...spec, artifactProxySocket: badFile })).toThrow('UNSAFE_ARTIFACT_PROXY_SOCKET');
  expect(() => buildLinuxContainerArgs({ ...spec, artifactProxySocket: '/tmp/../escape.sock' })).toThrow('UNSAFE_ARTIFACT_PROXY_SOCKET');

  const sockPath = join(root, 'mirror.sock');
  const srv = createServer(socket => socket.end('mirror-ok'));
  await new Promise<void>(r => srv.listen(sockPath, r));
  try {
    expect(() => buildLinuxContainerArgs({ ...spec, artifactProxySocket: sockPath }, { proxyNetwork: 'private' }))
      .toThrow('LAB_REQUIRES_NETWORK_NONE');
    const dockerBin = join(root, 'docker');
    writeFileSync(dockerBin, '#!/bin/sh\necho "name=rootless"\n', { mode: 0o700 });
    const driver = new LinuxContainerIsolationDriver({ dockerBin });
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'linux' });
    try {
      const launch = driver.prepareLaunch({
        ...spec,
        labImage: 'registry.internal/detent/go:1',
        artifactProxySocket: sockPath,
        allowedEndpoints: [{ host: '127.0.0.1', port: 4321 }],
      });
      try {
        const launchDir = dirname(launch.dshBin);
        const entry = readFileSync(join(launchDir, 'entry.mjs'), 'utf8');
        expect(entry).toContain('process.env.PATH');
        expect(entry).toContain('/opt/dsh/node_modules/.bin');
        expect(entry).toContain('/usr/local/bin');
        const wrapper = readFileSync(launch.dshBin, 'utf8');
        expect(wrapper).toContain('DETENT_ARTIFACT_PROXY_SOCKET=' + join(launchDir, 'artifact-relay'));
        expect(wrapper).not.toContain('DETENT_ARTIFACT_PROXY_SOCKET=' + sockPath);
        expect(wrapper).toContain('--network=none');
      } finally { launch.cleanup(); }
    } finally { Object.defineProperty(process, 'platform', descriptor); }
  } finally {
    await new Promise<void>(r => srv.close(() => r()));
  }
});

it('clamps project labResources to finite host caps including fractional CPU limits', () => {
  const spec = fixture();
  const labResources = { cpus: 12, memoryMb: 16384, pidsLimit: 1024 };
  for (const key of ['DETENT_MAX_LAB_CPUS', 'DETENT_MAX_LAB_MEMORY_MB', 'DETENT_MAX_LAB_PIDS']) vi.stubEnv(key, undefined);
  expect(buildLinuxContainerArgs(spec)).toEqual(expect.arrayContaining(['--memory=2g', '--cpus=2', '--pids-limit=256']));
  expect(buildLinuxContainerArgs({ ...spec, labResources })).toEqual(expect.arrayContaining([
    '--memory=4096m', '--cpus=4', '--pids-limit=512',
  ]));
  vi.stubEnv('DETENT_MAX_LAB_CPUS', '3.5');
  vi.stubEnv('DETENT_MAX_LAB_MEMORY_MB', '8192');
  vi.stubEnv('DETENT_MAX_LAB_PIDS', '128');
  expect(buildLinuxContainerArgs({ ...spec, labResources })).toEqual(expect.arrayContaining([
    '--memory=8192m', '--cpus=3.5', '--pids-limit=128',
  ]));
  expect(buildLinuxContainerArgs(spec)).toContain('--pids-limit=128');
  for (const invalid of [{ cpus: Infinity }, { memoryMb: NaN }, { pidsLimit: 0 }])
    expect(() => buildLinuxContainerArgs({ ...spec, labResources: { ...labResources, ...invalid } })).toThrow('INVALID_LAB_RESOURCES');
  vi.stubEnv('DETENT_MAX_LAB_CPUS', 'bad');
  expect(() => buildLinuxContainerArgs(spec)).toThrow('INVALID_LAB_RESOURCES');
});
