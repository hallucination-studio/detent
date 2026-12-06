import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { E2EGitLabDriver } from './gitlab-driver.js';

const run = promisify(execFile);
export const healthCheck = '#!/bin/sh\nset -eu\ntest "$(cat health.txt)" = healthy\n';
const pipelineConfig = 'repository-check:\n  script:\n    - sh check.sh\n';

export async function seedHealthCheck(gl: E2EGitLabDriver, project: number, readme: string) {
  await gl.seedFiles(project, [
    { file_path: 'health.txt', content: 'healthy\n' },
    { file_path: 'check.sh', content: healthCheck },
  ]);
  await gl.upsertFile(project, '.gitlab-ci.yml', pipelineConfig, 'Run the repository check on each branch');
  await gl.upsertFile(project, 'README.md', readme + '\n\nGitLab CI runs the repository check on every branch. Check the pipeline for the proposed commit before review.\n', 'Document branch checks');
}

export async function passedHealthCheck(gl: E2EGitLabDriver, project: number, branch: string, sha: string) {
  const pipeline = await gl.latestPipeline(project, branch, sha);
  if (!pipeline || pipeline.ref !== branch || pipeline.sha !== sha || pipeline.status !== 'success') return false;
  if (await gl.getFile(project, '.gitlab-ci.yml', sha) !== pipelineConfig) throw Error('Repository CI configuration was changed');
  return (await gl.pipelineJobs(project, pipeline.id)).some(job => job.name === 'repository-check' && job.status === 'success' && job.runner);
}

export async function repositoryCheck(directory: string) {
  const name = 'detent-check-' + randomUUID();
  try {
    await run('docker', ['run', '--name', name, '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--pids-limit', '32', '--memory', '64m', '--cpus', '0.5', '--user', '65534:65534',
      '--mount', 'type=bind,src=' + directory + ',dst=/work,readonly', '--workdir', '/work',
      'busybox:1.36', 'env', '-i', 'PATH=/bin:/usr/bin', 'sh', 'check.sh'], { timeout: 30000 });
  } finally {
    await run('docker', ['rm', '-f', name]).catch((error: Error & { stderr?: string }) => {
      if (!error.stderr?.includes('No such container')) throw error;
    });
  }
}
