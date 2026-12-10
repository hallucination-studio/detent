import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Job } from './auth.js';

export interface WorkerJob {
  cwd: string;
  home: string;
  patch: string;
  sessionId: string;
  job: Job;
  timeoutMs: number;
}
async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function hasPersistedSession(home: string, sessionId: string) {
  const sessions = join(home, 'sessions');
  if (await exists(sessions)) {
    for (const project of await readdir(sessions, { withFileTypes: true })) {
      if (
        project.isDirectory() &&
        (await exists(join(sessions, project.name, sessionId, 'session.v4.jsonl.zstd')))
      )
        return true;
    }
  }
  return false;
}
export async function runIssue(input: WorkerJob) {
  const { cwd, home, patch, sessionId, job } = input;
  for (const directory of [cwd, home]) {
    for (const name of ['.credentials.yaml', '.env']) {
      if (await exists(join(directory, name))) throw Error('unexpected credential file');
    }
  }
  const persisted = await hasPersistedSession(home, sessionId);
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'HOME',
    'PATH',
    'LANG',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'DEEPSEEK_API_KEY',
    'BOT_SKILLS_DIR',
    'BOT_MCP_URL',
    'BOT_TURN_TOKEN',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  await using harness = new DeepSeekHarness({
    profile: 'sdk',
    patches: [patch],
    cwd,
    processCwd: cwd,
    dshHome: home,
    env,
    requestTimeoutMs: input.timeoutMs,
  });
  const session = persisted ? await harness.resumeSession(sessionId) : harness.session(sessionId);
  const result = await session.run(JSON.stringify({ eventKind: job.actor.eventKind, ...job.event }));
  if (result.finishReason !== 'completed') throw Error('worker ended: ' + (result.finishReason ?? 'unknown'));
  return result.finalResponse;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const parentExited = () => process.kill(-process.pid, 'SIGKILL');
  process.once('disconnect', parentExited);
  process.once('message', async (job: WorkerJob) => {
    try {
      const text = await runIssue(job);
      process.send?.({ text });
    } catch (error) {
      process.send?.({ error: error instanceof Error ? error.message : 'worker failed' });
      process.exitCode = 1;
    } finally {
      process.removeListener('disconnect', parentExited);
      process.disconnect?.();
    }
  });
}
