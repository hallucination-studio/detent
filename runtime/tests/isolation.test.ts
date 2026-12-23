import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { connect, createServer, Server } from 'node:net';
import { text } from 'node:stream/consumers';
import { MacosSeatbeltIsolationDriver } from '../src/isolation/macos-seatbelt.ts';
import * as sockets from '../src/isolation/linux-container.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sdk from '@deepseek-ai/dsh-sdk-client/package.json' with { type: 'json' };
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { launcher } from '../src/isolation/types.ts';
import { assertAllowedLabImage, buildLinuxContainerArgs, linuxContainerEntry, LinuxContainerIsolationDriver, selectIsolationDriver } from '../src/index.js';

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
    hubDir: directory('hub'), detentCliPath: input('detent'), readonlyPaths: [input('snapshot')], caCerts: [input('ca.pem')],
  };
}

it('uses a writable private layer with exclusively read-only host binds', () => {
  const spec = fixture();
  const args = buildLinuxContainerArgs(spec);
  expect(args.at(-1)).toBe('detent-dsh:' + sdk.version);
  expect(args).toEqual(expect.arrayContaining(['--rm', '--ipc=private', '--shm-size=256m', '--pull=never', '--user', '0:0', '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true', '--network=none', '--pids-limit=512', '--memory=4096m', '--cpus=2']));
  const mounts = args.filter(s => s.startsWith('type=bind,'));
  expect(args).not.toContain('--read-only');
  expect(args).toEqual(expect.arrayContaining(['DETENT_GATEWAY_URL', 'DETENT_GATEWAY_TOKEN']));
  expect(mounts.every(m => m.endsWith(',readonly'))).toBe(true);
  expect(mounts.some(m => m.includes('src=' + spec.hubDir + ',dst=/hub,'))).toBe(true);
  expect(mounts.some(m => m.includes('src=' + spec.detentCliPath + ',dst=/usr/local/bin/detent,'))).toBe(true);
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
  expect(buildLinuxContainerArgs(spec).filter(arg => arg.startsWith('--network='))).toEqual(['--network=none']);
  expect(() => selectIsolationDriver('win32')).toThrow('UNSUPPORTED_ISOLATION_PLATFORM');
  expect(() => selectIsolationDriver('darwin', { DETENT_ISOLATION_DRIVER: 'worker-pool' })).toThrow('WORKER_POOL_DISABLED');
  expect(() => selectIsolationDriver('linux', { DETENT_ISOLATION_DRIVER: 'worker-pool' })).toThrow('WORKER_POOL_DISABLED');
  expect(() => selectIsolationDriver('darwin', { DETENT_ISOLATION_DRIVER: 'unknown-driver' })).toThrow('UNSUPPORTED_ISOLATION_DRIVER');
  expect(() => selectIsolationDriver('darwin', { DETENT_ISOLATION_DRIVER: 'linux' })).toThrow('UNSUPPORTED_ISOLATION_DRIVER');
});

it.each(['darwin', 'linux'] as const)('prepares and cleans an isolated %s launcher with a bounded local shell', async platform => {
  const spec = fixture();
  const dockerBin = join(root, 'docker');
  writeFileSync(dockerBin, '#!/bin/sh\necho "name=rootless"\n', { mode: 0o700 });
  const driver = selectIsolationDriver(platform, { DETENT_LINUX_DOCKER_BIN: dockerBin });
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    // Inspect both generated launchers without requiring a running Docker daemon.
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    const launch = await driver.prepareLaunch(spec);
    try {
      expect(launch.dshBin.startsWith(root + '/')).toBe(false);
      const shell = join(dirname(launch.dshBin), 'scrubbed-shell.mjs');
      expect(statSync(shell).mode & 0o777).toBe(0o400);
      const source = readFileSync(shell, 'utf8');
      expect(source).toContain('@deepseek-ai/dsh-bash-local');
      expect(source).toContain('extends LocalBashExecutor');
      expect(source).toContain('const keys = ["DETENT_MODEL_SESSION_TOKEN", "DETENT_MODEL_PROXY_URL"]');
      expect(source).toContain('["DETENT_GATEWAY_URL", "DETENT_GATEWAY_TOKEN"]');
      expect(parse(readFileSync(launch.extraPatches[0], 'utf8'))).toEqual([
        { id: 'bash-sandbox', disabled: true },
        { insert: [{ id: 'lab-bash', name: shell,
          config: { timeoutMs: 30_000, maxTimeoutMs: 600_000 } }] },
      ]);
      const wrapper = readFileSync(launch.dshBin, 'utf8');
      expect(wrapper).toContain(dirname(shell));
      const terms = platform === 'darwin'
        ? ['/usr/bin/sandbox-exec', '/private/var/db/dyld', '/private/preboot', '/private/var/db/timezone',
          '(deny process-info* (target others))', '(deny file-write*', realpathSync('node_modules'), join(dirname(realpathSync('node_modules')), 'package.json')]
        : [dockerBin, '/docker.sock', '--network=none', '--cap-drop=ALL'];
      for (const term of [...terms, spec.readonlyPaths[0], spec.skillsDir, spec.hubDir, spec.detentCliPath]) expect(wrapper).toContain(term);
    } finally { launch.cleanup(); }
    expect(existsSync(dirname(launch.dshBin))).toBe(false);
    if (platform === 'linux') {
      writeFileSync(dockerBin, '#!/bin/sh\necho "name=other"\n');
      expect(() => driver.prepareLaunch(spec)).toThrow('ROOTLESS_DOCKER_REQUIRED');
    }
  } finally { Object.defineProperty(process, 'platform', descriptor); }
});

it('enforces image allowlists, preserves image PATH, and rejects invalid sockets', () => {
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

  expect(() => buildLinuxContainerArgs({ ...spec, gatewaySocket: badFile })).toThrow('UNSAFE_GATEWAY_SOCKET');
});

it('generates private gateway and artifact relays inside the offline container', () => {
  const entry = linuxContainerEntry([], { gatewayRelayPath: '/run/session/gateway', artifactRelayPath: '/run/session/artifacts' });
  expect(entry).toContain('env.DETENT_GATEWAY_URL = "http://127.0.0.1:" + await forward("/run/session/gateway", 0)');
  expect(entry).toContain('await forward(env.DETENT_ARTIFACT_PROXY_SOCKET, 0)');
  expect(entry).not.toContain('DETENT_GATEWAY_TOKEN');
  expect(entry).toContain('env.NO_PROXY = "127.0.0.1,localhost,::1"');
});

it('passes the gateway session to real bash after the stock DSH parent scrub and drops both model variables', () => {
  const shell = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-bash-local'));
  const launch = launcher('test', shell, () => [process.execPath]);
  try {
    const script = `
      import { execFileSync } from 'node:child_process';
      import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess';
      import Shell from ${JSON.stringify(join(dirname(launch.dshBin), 'scrubbed-shell.mjs'))};
      const runner = { executeArgv(spec, [bin, ...args]) {
        const env = { ...scrubbedParentEnv(), ...spec.env, ...spec.dshEnv };
        process.stdout.write(execFileSync(bin, args, { env }));
      } };
      Shell.prototype.execute.call(runner, {
        command: 'env', env: { DETENT_MODEL_SESSION_TOKEN: 'model' }, dshEnv: { DETENT_MODEL_PROXY_URL: 'endpoint' },
      });
    `;
    const env = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', env: { PATH: '/usr/bin:/bin', DETENT_GATEWAY_TOKEN: 'session', DETENT_GATEWAY_URL: 'loopback',
        DETENT_MODEL_PROXY_URL: 'model-url', DETENT_MODEL_SESSION_TOKEN: 'model-cap' },
    });
    expect(env).toContain('DETENT_GATEWAY_TOKEN=session');
    expect(env).toContain('DETENT_GATEWAY_URL=loopback');
    expect(env).not.toContain('DETENT_MODEL_');
  } finally { launch.cleanup(); }
});

it('binds real Unix relays without mounting the original host sockets', async context => {
  const spec = fixture();
  const sockPath = join(root, 'mirror.sock');
  const srv = createServer(socket => socket.end('mirror-ok'));
  srv.listen(sockPath);
  try { await once(srv, 'listening'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') context.skip('Host sandbox blocks Unix listeners');
    throw error;
  }
  try {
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
        gatewaySocket: sockPath,
        allowedEndpoints: [{ host: '127.0.0.1', port: 4321 }],
      });
      try {
        const launchDir = dirname(launch.dshBin);
        const entry = readFileSync(join(launchDir, 'entry.mjs'), 'utf8');
        expect(entry).toContain('process.env.PATH');
        expect(entry).toContain('env.DETENT_GATEWAY_URL = "http://127.0.0.1:" + await forward(');
        expect(entry).toContain(join(launchDir, 'gateway-relay'));
        expect(entry).not.toContain(sockPath);
        expect(entry).not.toContain('DETENT_GATEWAY_TOKEN');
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
  expect(buildLinuxContainerArgs(spec)).toEqual(expect.arrayContaining(['--memory=4096m', '--cpus=2', '--pids-limit=512']));
  expect(buildLinuxContainerArgs({ ...spec, labResources })).toEqual(expect.arrayContaining([
    '--memory=8192m', '--cpus=8', '--pids-limit=1024',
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

it('exports private history through the lease barrier without a guest-writable bind', async () => {
  const spec = fixture();
  const history = join(root, 'history'), origin = join(root, 'origin');
  for (const dir of [history, origin]) mkdirSync(dir, { mode: 0o700 });
  const dockerBin = join(root, 'docker');
  writeFileSync(dockerBin, `#!/bin/sh
set -eu
case "$3" in
  info) echo "name=rootless" ;;
  cp) mkdir "$5" && echo new > "$5/turn" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(history, 'turn'), 'original');
  const driver = new LinuxContainerIsolationDriver({ dockerBin });
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'linux' });
  try {
    const launch = driver.prepareLaunch({ ...spec, memory: { root, history, origin } });
    try {
      expect(readFileSync(launch.dshBin, 'utf8')).toContain('dst=/run/detent-history,bind-recursive=disabled,readonly');
      await expect(launch.syncHistory!(async () => { throw Error('STALE_SESSION_LEASE'); })).rejects.toThrow('STALE_SESSION_LEASE');
      expect(readFileSync(join(history, 'turn'), 'utf8')).toBe('original');
      await launch.syncHistory!(async () => undefined);
      expect(readFileSync(join(history, 'turn'), 'utf8')).toBe('new\n');
      expect(statSync(join(history, 'turn')).mode & 0o777).toBe(0o600);
    } finally { launch.cleanup(); }
  } finally { Object.defineProperty(process, 'platform', descriptor); }
});

async function seatbelt(socket: string) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'darwin' });
  try {
    return await new MacosSeatbeltIsolationDriver().prepareLaunch({
      ...fixture(), artifactProxySocket: socket, gatewaySocket: socket,
    });
  } finally { Object.defineProperty(process, 'platform', descriptor); }
}

it('passes the fixed proxy and bypass list through the filtered Seatbelt launcher', async () => {
  const path = join(root, 'mirror.sock');
  vi.spyOn(sockets, 'validateSocket').mockReturnValue(path);
  vi.spyOn(sockets, 'validateArtifactProxySocket').mockReturnValue(path);
  let port = 9900;
  vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server) {
    queueMicrotask(() => this.emit('listening'));
    return this;
  });
  vi.spyOn(Server.prototype, 'address').mockImplementation(() => ({ address: '127.0.0.1', family: 'IPv4', port: ++port }));
  const launch = await seatbelt(path);
  try {
    const wrapper = readFileSync(launch.dshBin, 'utf8');
    expect(launch.envOverrides.DETENT_GATEWAY_URL).toBe('http://127.0.0.1:9901');
    expect(wrapper).toContain('localhost:9902');
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy']) {
      const expected = key.toLowerCase() === 'no_proxy' ? '127.0.0.1,localhost,::1' : 'http://127.0.0.1:9902';
      expect(launch.envOverrides[key]).toBe(expected);
      expect(wrapper).toContain(key + '=' + expected);
    }
  } finally { launch.cleanup(); }
});

it('forwards Seatbelt artifact traffic to the validated Unix socket', async context => {
  const socket = join(root, 'proxy.sock');
  const mirror = createServer(peer => peer.end('mirror-ok'));
  try {
    mirror.listen(socket);
    await once(mirror, 'listening');
    const launch = await seatbelt(socket);
    try {
      const { hostname, port } = new URL(launch.envOverrides.HTTP_PROXY!);
      expect(hostname).toBe('127.0.0.1');
      expect(await text(connect(Number(port), hostname))).toBe('mirror-ok');
    } finally { launch.cleanup(); }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'EPERM' && err.syscall === 'listen') context.skip('Host sandbox blocks local listeners');
    throw error;
  } finally { mirror.close(); }
});
