import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

export async function createTurnSandbox() {
  const rootDir = await realpath(await mkdtemp(join(tmpdir(), 'detent-turn-')));
  onTestFinished(() => rm(rootDir, { recursive: true, force: true }));
  const workspaceRoot = join(rootDir, 'workspace');
  const agentHome = join(rootDir, 'home');
  await Promise.all([mkdir(workspaceRoot), mkdir(agentHome)]);
  return { rootDir, workspaceRoot, agentHome };
}
