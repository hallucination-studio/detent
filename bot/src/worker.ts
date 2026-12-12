import { DeepSeekHarness, type DeepSeekHarnessOptions } from '@deepseek-ai/dsh-sdk-client';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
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

export function extractTurnResponse(events: readonly unknown[], fallback: string): string {
  const segments: string[] = [];
  for (const event of events) {
    const entry = event as { type?: string; data?: { message?: { content?: unknown } } } | null;
    if (entry?.type !== 'assistant/message') continue;
    const content = entry.data?.message?.content;
    if (!Array.isArray(content) || content.some((b) => b?.type === 'tool-call' || b?.type === 'tool_use'))
      continue;
    const text = content.map((b) => b?.type === 'text' && typeof b.text === 'string' ? b.text : '').join('');
    if (text.trim() && text.trim() !== segments.at(-1)?.trim()) segments.push(text);
  }
  return segments.length ? segments.join('\n\n') : fallback;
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
    'TMPDIR',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'DEEPSEEK_API_KEY',
    'DEEPSEEK_BASE_URL',
    'model',
    'BOT_SKILLS_DIR',
    'BOT_REASONING_EFFORT',
    'BOT_MAX_TOKENS',
    'BOT_THINKING_FORMAT',
    'BOT_THINKING_BUDGET_FIELD',
    'BOT_MAX_TOKENS_FIELD',
    'BOT_MCP_URL',
    'BOT_TURN_TOKEN',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const reasoningEffort = env.BOT_REASONING_EFFORT
    ? z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], {
        error: 'invalid BOT_REASONING_EFFORT',
      }).parse(env.BOT_REASONING_EFFORT) as DeepSeekHarnessOptions['reasoningEffort']
    : undefined;
  const maxTokens = env.BOT_MAX_TOKENS
    ? z.int({ error: 'BOT_MAX_TOKENS must be a positive integer' })
        .positive('BOT_MAX_TOKENS must be a positive integer').parse(Number(env.BOT_MAX_TOKENS))
    : undefined;
  z.enum(['thinking_budget', 'thinking_token_budget', 'thinking_budget_tokens'], {
    error: 'invalid BOT_THINKING_BUDGET_FIELD',
  }).optional().parse(env.BOT_THINKING_BUDGET_FIELD);
  z.enum(['max_tokens', 'max_completion_tokens'], {
    error: 'invalid BOT_MAX_TOKENS_FIELD',
  }).optional().parse(env.BOT_MAX_TOKENS_FIELD);
  const patches = [patch];
  if (process.env.provider === 'openai-compatible') {
    if (!env.model || !env.DEEPSEEK_BASE_URL || !env.DEEPSEEK_API_KEY)
      throw Error('The OpenAI-compatible route requires model, DEEPSEEK_BASE_URL and DEEPSEEK_API_KEY');
    patches.push(join(dirname(patch), 'openai-compatible.patch.yml'));
  }
  await using harness = new DeepSeekHarness({
    profile: 'sdk',
    provider: process.env.provider,
    model: process.env.model,
    reasoningEffort,
    maxTokens,
    patches,
    cwd,
    processCwd: cwd,
    dshHome: home,
    env,
    initializeTimeoutMs: Math.min(input.timeoutMs, 60_000),
    requestTimeoutMs: input.timeoutMs,
  });
  const session = persisted ? await harness.resumeSession(sessionId) : harness.session(sessionId);
  const result = await session.run(JSON.stringify({ eventKind: job.actor.eventKind, ...job.event }));
  if (result.finishReason !== 'completed') {
    const end = result.events.findLast((event) => event.type === 'turn/end');
    const code = end?.data.reason.kind === 'error' ? end.data.reason.error.code : undefined;
    const detail = typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? ' · ' + code : '';
    throw Error('worker ended: ' + (result.finishReason ?? 'unknown') + detail);
  }
  return extractTurnResponse(result.events, result.finalResponse);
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
