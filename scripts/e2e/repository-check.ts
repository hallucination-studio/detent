import type { InfraRunner } from './infra.js';
import type { E2EGitLabDriver } from './gitlab-driver.js';

export const healthCheck = '#!/bin/sh\nset -eu\ntest "$(cat health.txt)" = healthy\n';
const pipelineConfig = 'repository-check:\n  script:\n    - sh check.sh\n';

export async function seedHealthCheck(gl: E2EGitLabDriver, project: number, readme: string) {
  await gl.seedFiles(project, [
    { file_path: 'health.txt', content: 'healthy\n' },
    { file_path: 'check.sh', content: healthCheck },
    { file_path: '.gitlab-ci.yml', content: pipelineConfig },
    { file_path: 'README.md', content: readme + '\n\nGitLab CI runs the repository check on every branch. Check the pipeline for the proposed commit before review.\n' },
  ], 'Seed repository check fixture');
}

export async function passedHealthCheck(gl: E2EGitLabDriver, project: number, branch: string, sha: string) {
  const pipeline = await gl.latestPipeline(project, branch, sha);
  if (!pipeline || pipeline.ref !== branch || pipeline.sha !== sha || pipeline.status !== 'success') return false;
  if (await gl.getFile(project, '.gitlab-ci.yml', sha) !== pipelineConfig) throw Error('Repository CI configuration was changed');
  return (await gl.pipelineJobs(project, pipeline.id)).some(job => job.name === 'repository-check' && job.status === 'success' && job.runner);
}

export function repositoryCheck(infra: InfraRunner, files: Record<string, string>) {
  return infra.runIsolatedBusyboxCheck(files);
}
