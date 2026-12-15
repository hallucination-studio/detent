import { spawnSync } from 'node:child_process';
import { verifyRunnerImage } from './runner-image-manifest.ts';

const root = '/opt/detent-runner';
const args = process.argv.slice(2);
function run(argv: string[], env = process.env) {
  const result = spawnSync(process.execPath, argv, { stdio: 'inherit', env });
  return result.status ?? 1;
}

try {
  if (verifyRunnerImage(process.cwd(), root)) {
    const modules = root + '/node_modules';
    const dist = root + '/dist';
    process.exitCode = run([dist + '/gitlab/src/dispatcher.js', ...args], {
      ...process.env, DETENT_RUNNER_DIST: dist, DETENT_RUNNER_NODE_MODULES: modules, NODE_PATH: modules,
    });
  } else {
    process.exitCode = run(['scripts/ensure-deps.ts']) ||
      run(['--import', 'tsx', 'gitlab/src/dispatcher.ts', ...args]);
  }
} catch (error) {
  console.error(error instanceof Error && error.message === 'IMMUTABLE_RUNNER_REQUIRED'
    ? 'IMMUTABLE_RUNNER_REQUIRED' : 'RUNNER_IMAGE_DIGEST_MISMATCH');
  process.exitCode = 1;
}
