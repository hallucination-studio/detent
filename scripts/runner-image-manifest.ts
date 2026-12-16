import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const roots = ['clearinghouse/src', 'effects/src', 'gitlab/src', 'runtime', 'verification/src', 'solutions', 'storage/src', 'scripts'];
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function fileHash(path: string) {
  if (!lstatSync(path).isFile()) throw Error('INVALID_RUNNER_FILE');
  return sha(readFileSync(path));
}

function files(root: string, dir: string, source: boolean): string[] {
  const path = join(root, dir);
  if (!lstatSync(path).isDirectory()) throw Error('INVALID_RUNNER_DIRECTORY');
  return readdirSync(path, { withFileTypes: true }).flatMap(entry => {
    const name = dir ? dir + '/' + entry.name : entry.name;
    if (entry.isDirectory()) return source && entry.name === 'tests' ? [] : files(root, name, source);
    if (!entry.isFile()) throw Error('INVALID_RUNNER_FILE');
    return !source || (name.endsWith('.ts') && !name.endsWith('.test.ts')) ? [name] : [];
  });
}

function treeHash(root: string, paths: string[]) {
  const hash = createHash('sha256');
  for (const path of paths.sort()) hash.update(JSON.stringify([path, fileHash(join(root, path))]));
  return hash.digest('hex');
}

export function computeRepoFingerprint(repoDir: string) {
  const inputs = ['package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.build.json',
    ...roots.flatMap(dir => files(repoDir, dir, true))];
  return {
    node: process.versions.node, abi: process.versions.modules,
    packageJsonSha256: fileHash(join(repoDir, 'package.json')),
    packageLockSha256: fileHash(join(repoDir, 'package-lock.json')),
    sourceSha256: treeHash(repoDir, inputs),
  };
}

export function runnerManifest(repoDir: string, runnerDir: string) {
  const dist = join(runnerDir, 'dist');
  const compiled = files(dist, '', false);
  if (!compiled.includes('gitlab/src/dispatcher.js')) throw Error('MISSING_DISPATCHER');
  return { ...computeRepoFingerprint(repoDir), distSha256: treeHash(dist, compiled) };
}

export function verifyRunnerImage(repoDir: string, runnerDir = '/opt/detent-runner') {
  const path = join(runnerDir, 'manifest.json');
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      if (process.env.DETENT_PROTECTED_IMMUTABLE === '1') throw Error('IMMUTABLE_RUNNER_REQUIRED');
      return false;
    }
    if (!stat.isFile()) throw Error();
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    const expected = runnerManifest(repoDir, runnerDir);
    if (Object.entries(expected).some(([key, value]) => manifest[key] !== value)) throw Error();
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === 'IMMUTABLE_RUNNER_REQUIRED') throw error;
    throw Error('RUNNER_IMAGE_DIGEST_MISMATCH');
  }
}

export function verifyImmutableRunnerImage(runnerDir = '/opt/detent-runner'): true {
  const path = join(runnerDir, 'manifest.json');
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) throw Error('IMMUTABLE_RUNNER_REQUIRED');
    if (!stat.isFile()) throw Error();
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    const dist = join(runnerDir, 'dist');
    const compiled = files(dist, '', false);
    if (manifest.node !== process.versions.node || manifest.abi !== process.versions.modules ||
        manifest.packageJsonSha256 !== fileHash(join(runnerDir, 'package.json')) ||
        manifest.packageLockSha256 !== fileHash(join(runnerDir, 'package-lock.json')) ||
        !compiled.includes('gitlab/src/dispatcher.js') || manifest.distSha256 !== treeHash(dist, compiled))
      throw Error();
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === 'IMMUTABLE_RUNNER_REQUIRED') throw error;
    throw Error('RUNNER_IMAGE_DIGEST_MISMATCH');
  }
}

if (import.meta.main) {
  const root = process.cwd();
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(runnerManifest(root, root)) + '\n', { flag: 'wx' });
}
