import { spawnSync } from 'node:child_process';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyImmutableRunnerImage, verifyRunnerImage } from './runner-image-manifest.ts';

const root = '/opt/detent-runner';

export function resolveProtectedJobLaunch(options: {
  cwd: string; runnerDir: string; scriptPath: string; mode?: string;
}) {
  const { cwd, runnerDir, scriptPath, mode } = options;
  const dist = join(runnerDir, 'dist');
  const hubMode = mode === 'hub' || resolve(scriptPath).startsWith(resolve(dist) + sep);
  if (hubMode) verifyImmutableRunnerImage(runnerDir);
  else if (!verifyRunnerImage(cwd, runnerDir)) return { portable: true as const };

  const modules = join(runnerDir, 'node_modules');
  return {
    argv: [join(dist, 'gitlab/src/dispatcher.js')],
    env: { DETENT_RUNNER_DIST: dist, DETENT_RUNNER_NODE_MODULES: modules, NODE_PATH: modules },
  };
}

function run(argv: string[], env = process.env) {
  const result = spawnSync(process.execPath, argv, { stdio: 'inherit', env });
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const launch = resolveProtectedJobLaunch({ cwd: process.cwd(), runnerDir: root, scriptPath: process.argv[1] });
    if (launch.portable) {
      process.exitCode = run(['scripts/ensure-deps.ts']) ||
        run(['--import', 'tsx', 'gitlab/src/dispatcher.ts', ...args]);
    } else {
      process.exitCode = run([...launch.argv, ...args], { ...process.env, ...launch.env });
    }
  } catch (error) {
    console.error(error instanceof Error && error.message === 'IMMUTABLE_RUNNER_REQUIRED'
      ? 'IMMUTABLE_RUNNER_REQUIRED' : 'RUNNER_IMAGE_DIGEST_MISMATCH');
    process.exitCode = 1;
  }
}
