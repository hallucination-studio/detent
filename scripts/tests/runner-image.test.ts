import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { computeRepoFingerprint, runnerManifest, verifyImmutableRunnerImage, verifyRunnerImage } from '../runner-image-manifest.js';
import { resolveProtectedJobLaunch } from '../run-protected-job.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'runner-'));
  for (const name of ['clearinghouse/src', 'effects/src', 'gitlab/src', 'runtime', 'verification/src', 'solutions',
    'storage/src', 'scripts', 'dist/gitlab/src', 'runtime/tests']) mkdirSync(join(root, name), { recursive: true });
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.build.json',
    'gitlab/src/dispatcher.ts', 'dist/gitlab/src/dispatcher.js']) writeFileSync(join(root, name), '{}');
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(runnerManifest(root, root)));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('accepts an identical checkout independent of test sources', () => {
  const before = computeRepoFingerprint(root);
  writeFileSync(join(root, 'runtime/tests/test.ts'), 'test');
  expect(computeRepoFingerprint(root)).toEqual(before);
  expect(verifyRunnerImage(root, root)).toBe(true);
});

it.each(['package-lock.json', 'package.json', 'tsconfig.json', 'scripts/new.ts', 'gitlab/src/dispatcher.ts',
  'dist/gitlab/src/dispatcher.js', 'manifest.json'])('fails closed on drift in %s', path => {
  writeFileSync(join(root, path), 'changed');
  expect(() => verifyRunnerImage(root, root)).toThrow('RUNNER_IMAGE_DIGEST_MISMATCH');
});

it('refuses an absent immutable image before invoking the portable installer', () => {
  const { status, stderr } = spawnSync(process.execPath, ['scripts/run-protected-job.ts', 'verify'], {
    env: { ...process.env, DETENT_PROTECTED_IMMUTABLE: '1' }, encoding: 'utf8',
  });
  expect(status).toBe(1);
  expect(stderr.trim()).toBe('IMMUTABLE_RUNNER_REQUIRED');
});

it('verifies a frozen runner from an empty Hub without engine sources in either directory', () => {
  const cwd = join(root, 'hub');
  mkdirSync(cwd);
  for (const dir of ['clearinghouse', 'effects', 'gitlab', 'runtime', 'verification', 'solutions', 'storage', 'scripts'])
    rmSync(join(root, dir), { recursive: true });
  const module = new URL('../runner-image-manifest.ts', import.meta.url);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    'import { verifyImmutableRunnerImage } from ' + JSON.stringify(module.href) +
    '; console.log(verifyImmutableRunnerImage(process.argv[1]))', root], { cwd, encoding: 'utf8' });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe('true');
});

it('requires a manifest for immutable verification', () => {
  rmSync(join(root, 'manifest.json'));
  expect(() => verifyImmutableRunnerImage(root)).toThrow('IMMUTABLE_RUNNER_REQUIRED');
});

it.each(['package.json', 'package-lock.json', 'dist/gitlab/src/dispatcher.js', 'manifest.json'])(
  'rejects immutable runner drift in %s', path => {
    writeFileSync(join(root, path), 'changed');
    expect(() => verifyImmutableRunnerImage(root)).toThrow('RUNNER_IMAGE_DIGEST_MISMATCH');
  });

it.each(['node', 'abi', 'packageJsonSha256', 'packageLockSha256', 'distSha256'])(
  'rejects valid JSON with a mismatched %s', field => {
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ ...runnerManifest(root, root), [field]: 'changed' }));
    expect(() => verifyImmutableRunnerImage(root)).toThrow('RUNNER_IMAGE_DIGEST_MISMATCH');
  });

it('rejects a non-regular manifest', () => {
  rmSync(join(root, 'manifest.json'));
  mkdirSync(join(root, 'manifest.json'));
  expect(() => verifyImmutableRunnerImage(root)).toThrow('RUNNER_IMAGE_DIGEST_MISMATCH');
});

function frozenLaunch() {
  const modules = join(root, 'node_modules');
  return {
    argv: [join(root, 'dist/gitlab/src/dispatcher.js')],
    env: { DETENT_RUNNER_DIST: join(root, 'dist'), DETENT_RUNNER_NODE_MODULES: modules, NODE_PATH: modules },
  };
}

afterEach(() => vi.unstubAllEnvs());

it.each(['explicit', 'compiled'])('uses only the immutable runner for the %s Hub entry', entry => {
  vi.stubEnv('DETENT_PROTECTED_IMMUTABLE', undefined);
  const cwd = join(root, 'hub');
  mkdirSync(cwd);
  const options = { cwd, runnerDir: root, ...(entry === 'explicit'
    ? { mode: 'hub', scriptPath: join(root, 'scripts/run-protected-job.ts') }
    : { scriptPath: join(root, 'dist/scripts/run-protected-job.js') }) };
  expect(resolveProtectedJobLaunch(options)).toEqual(frozenLaunch());
  writeFileSync(join(root, 'package-lock.json'), 'changed');
  expect(() => resolveProtectedJobLaunch(options)).toThrow('RUNNER_IMAGE_DIGEST_MISMATCH');
  rmSync(join(root, 'manifest.json'));
  expect(() => resolveProtectedJobLaunch(options)).toThrow('IMMUTABLE_RUNNER_REQUIRED');
});

it('checks engine source drift and only permits portable launch for a missing, optional image', () => {
  const options = { cwd: root, runnerDir: root, scriptPath: join(root, 'scripts/run-protected-job.ts') };
  expect(resolveProtectedJobLaunch(options)).toEqual(frozenLaunch());
  writeFileSync(join(root, 'gitlab/src/dispatcher.ts'), 'changed');
  expect(() => resolveProtectedJobLaunch(options)).toThrow('RUNNER_IMAGE_DIGEST_MISMATCH');
  rmSync(join(root, 'manifest.json'));
  vi.stubEnv('DETENT_PROTECTED_IMMUTABLE', undefined);
  expect(resolveProtectedJobLaunch(options)).toEqual({ portable: true });
  expect(resolveProtectedJobLaunch({ ...options, scriptPath: join(root, 'dist-other/job.js') }))
    .toEqual({ portable: true });
  vi.stubEnv('DETENT_PROTECTED_IMMUTABLE', '1');
  expect(() => resolveProtectedJobLaunch(options)).toThrow('IMMUTABLE_RUNNER_REQUIRED');
});
