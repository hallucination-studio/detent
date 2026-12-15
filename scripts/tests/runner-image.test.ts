import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { computeRepoFingerprint, runnerManifest, verifyRunnerImage } from '../runner-image-manifest.js';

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
