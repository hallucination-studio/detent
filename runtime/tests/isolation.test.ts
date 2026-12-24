import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { parse } from 'yaml';
import { assertAllowedLabImage, resolveSafeLabsBase, selectIsolationDriver } from '../src/index.js';

let root: string;
beforeEach(() => {
  const base = join(process.cwd(), '.cache');
  mkdirSync(base, { recursive: true });
  root = realpathSync(mkdtempSync(join(base, 'isolation-')));
});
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

it('rejects unsupported or mismatched platforms and disabled drivers', () => {
  expect(() => selectIsolationDriver('win32', {})).toThrow('UNSUPPORTED_ISOLATION_PLATFORM');
  expect(() => selectIsolationDriver('linux', { DETENT_ISOLATION_DRIVER: 'worker-pool' })).toThrow('WORKER_POOL_DISABLED');
  expect(() => selectIsolationDriver('darwin', { DETENT_ISOLATION_DRIVER: 'unknown-driver' })).toThrow('UNSUPPORTED_ISOLATION_DRIVER');
  expect(() => selectIsolationDriver('darwin', { DETENT_ISOLATION_DRIVER: 'linux' })).toThrow('UNSUPPORTED_ISOLATION_DRIVER');
});

it.each(['darwin', 'linux'] as const)('launches stock DSH directly with a bounded sandbox shell on %s', async platform => {
  const spec = fixture();
  const driver = selectIsolationDriver(platform, { DETENT_ISOLATION_DRIVER: platform });
  expect(driver.platform).toBe(platform);
  const launch = await driver.prepareLaunch(spec);
  try {
    expect(launch.describe()).toBe('local-workspace');
    const shell = join(dirname(launch.dshBin), 'scrubbed-shell.mjs');
    expect(statSync(shell).mode & 0o777).toBe(0o400);
    const source = readFileSync(shell, 'utf8');
    expect(source).toContain('@deepseek-ai/dsh-bash-sandbox');
    expect(source).toContain('extends SandboxBashExecutor');
    expect(source).toContain('this.ctx.sandbox.confine');
    expect(parse(readFileSync(launch.extraPatches[0], 'utf8'))).toEqual([
      { id: 'bash-sandbox', disabled: true },
      { insert: [{ id: 'lab-bash', name: shell, config: { timeoutMs: 30_000, maxTimeoutMs: 600_000 } }] },
    ]);
    const wrapper = readFileSync(launch.dshBin, 'utf8');
    const cmd = JSON.parse(wrapper.split('\n')[0].slice('const argv = '.length, -1));
    expect(cmd).toEqual([process.execPath, expect.stringContaining('@deepseek-ai/dsh/')]);
    expect(wrapper).toContain(dirname(spec.detentCliPath) + ':');
  } finally { launch.cleanup(); }
  expect(existsSync(dirname(launch.dshBin))).toBe(false);
});

it('rejects root grants, missing inputs and noncanonical or non-socket gateways', async () => {
  const spec = fixture();
  const driver = selectIsolationDriver();
  const alias = join(root, 'alias');
  symlinkSync(spec.instructions, alias);
  for (const path of ['relative', '/tmp/../bad', '/tmp/.git/gateway', '/tmp/bad\0', '/tmp/bad\t', alias, spec.instructions])
    await expect(driver.prepareLaunch({ ...spec, gatewaySocket: path })).rejects.toThrow('UNSAFE_GATEWAY_SOCKET');
  for (const key of ['workspace', 'sessionHome', 'tmpDir', 'hubDir', 'detentCliPath', 'instructions'])
    await expect(driver.prepareLaunch({ ...spec, [key]: '/' })).rejects.toThrow('UNSAFE_MOUNT');
  await expect(driver.prepareLaunch({ ...spec, patches: [join(root, 'missing')] })).rejects.toThrow();
});

it('keeps generated launch files with the protected policy even when both writable directories are nested', async () => {
  const spec = fixture();
  const sessionHome = join(spec.workspace, 'home');
  const tmpDir = join(spec.workspace, 'tmp');
  mkdirSync(sessionHome);
  mkdirSync(tmpDir);
  const launch = await selectIsolationDriver().prepareLaunch({ ...spec, sessionHome, tmpDir });
  try {
    expect(dirname(dirname(launch.dshBin))).toBe(root);
    expect(dirname(dirname(launch.extraPatches[0]))).toBe(root);
  } finally { launch.cleanup(); }
});

it('rejects protected paths within or containing writable and system temporary roots', async () => {
  const spec = fixture();
  const driver = selectIsolationDriver();
  const homeInput = join(spec.sessionHome, 'profile');
  writeFileSync(homeInput, '');
  const link = join(root, 'alias');
  symlinkSync(homeInput, link);
  for (const path of [homeInput, link, spec.workspace, spec.tmpDir, root, '/tmp', tmpdir()])
    await expect(driver.prepareLaunch({ ...spec, readonlyPaths: [path] })).rejects.toThrow('UNSAFE_MOUNT');
  const temp = mkdtempSync(join(tmpdir(), 'unsafe-input-'));
  try {
    await expect(driver.prepareLaunch({ ...spec, instructions: temp })).rejects.toThrow('UNSAFE_MOUNT');
    await expect(driver.prepareLaunch({ ...spec, memory: { origin: spec.hubDir, history: temp } }))
      .rejects.toThrow('UNSAFE_MOUNT');
    const writableBin = join(spec.workspace, 'bin');
    symlinkSync(dirname(spec.detentCliPath), writableBin);
    await expect(driver.prepareLaunch({ ...spec, detentCliPath: join(writableBin, 'detent') })).rejects.toThrow('UNSAFE_MOUNT');
    const tempHop = join(root, 'temp-hop');
    symlinkSync(temp, tempHop);
    symlinkSync(dirname(spec.detentCliPath), join(temp, 'back'));
    await expect(driver.prepareLaunch({ ...spec, detentCliPath: join(tempHop, 'back', 'detent') })).rejects.toThrow('UNSAFE_MOUNT');
  } finally { rmSync(temp, { recursive: true, force: true }); }
  await expect(driver.prepareLaunch({ ...spec, workspace: spec.instructions })).rejects.toThrow('UNSAFE_MOUNT');
});

it('shares the safe Lab base across memory and review mirrors and skips unsafe defaults', () => {
  const memory = join(root, 'memory');
  const mirrors = join(memory, '.repo-mirrors');
  mkdirSync(mirrors, { recursive: true });
  for (const persistentDir of [memory, mirrors])
    expect(resolveSafeLabsBase({ persistentDir })).toBe(join(root, 'labs'));
  const link = join(root, 'alias');
  symlinkSync(tmpdir(), link);
  expect(() => resolveSafeLabsBase({ explicitDir: link })).toThrow('UNSAFE_MOUNT');
  expect(() => resolveSafeLabsBase({ explicitDir: '/' })).toThrow('UNSAFE_MOUNT');
  expect(resolveSafeLabsBase({ persistentDir: join(realpathSync(tmpdir()), 'memory') })).toBe(resolveSafeLabsBase());
});

it('validates project image metadata against the operator allowlist', () => {
  expect(assertAllowedLabImage('registry.internal/detent/go-lab:1.24', 'registry.internal/detent/,detent-dsh')).toBe('registry.internal/detent/go-lab:1.24');
  expect(assertAllowedLabImage('detent-dsh:0.3.0-rc.4', 'detent-dsh')).toBe('detent-dsh:0.3.0-rc.4');
  const digest = 'sha256:' + 'a'.repeat(64);
  expect(assertAllowedLabImage(`registry.internal/app@${digest}`, digest)).toBe(`registry.internal/app@${digest}`);
  expect(() => assertAllowedLabImage('detent-dsh-evil:1', 'detent-dsh')).toThrow('LAB_IMAGE_NOT_ALLOWED');
  expect(() => assertAllowedLabImage('registry.internal/detent-evil/x:1', 'registry.internal/detent/')).toThrow('LAB_IMAGE_NOT_ALLOWED');
  expect(() => assertAllowedLabImage('detent-dsh:1', '')).toThrow('LAB_IMAGE_NOT_ALLOWED');
});
