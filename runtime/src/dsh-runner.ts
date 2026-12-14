import { DeepSeekHarness, validatedSessionEvent, type DeepSeekHarnessOptions, type RunResult } from '@deepseek-ai/dsh-sdk-client';
import { existsSync, lstatSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { selectIsolationDriver, type IsolationDriver } from './isolation/index.js';
import type { RuntimeEndpoint } from './mcp-server.js';
import { hasPersistedSession, SessionManager, type RuntimeMode, type SessionPaths } from './sessions.js';

const sourceDir = fileURLToPath(new URL('../../dsh/', import.meta.url));
const profiles = existsSync(sourceDir) ? sourceDir : fileURLToPath(new URL('../../../dsh/', import.meta.url));
const instructions = join(profiles, 'LAB_AGENTS.md');

export function workerEnv(input: {
  sessionHome: string; tmpDir: string; url: string; token: string; skillsDir?: string; env?: NodeJS.ProcessEnv;
}) {
  const source = input.env ?? process.env;
  const clean: NodeJS.ProcessEnv = {
    HOME: input.sessionHome, TMPDIR: input.tmpDir, BOT_MCP_URL: input.url, BOT_TURN_TOKEN: input.token,
  };
  for (const key of ['PATH', 'LANG', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'DEEPSEEK_API_KEY',
    'DEEPSEEK_BASE_URL', 'model', 'BOT_REASONING_EFFORT', 'BOT_MAX_TOKENS', 'BOT_THINKING_FORMAT',
    'BOT_THINKING_BUDGET_FIELD', 'BOT_MAX_TOKENS_FIELD'])
    if (source[key]) clean[key] = source[key];
  const skills = input.skillsDir ?? source.BOT_SKILLS_DIR;
  if (skills) clean.BOT_SKILLS_DIR = skills;
  return clean;
}

// Count direct invocations separately from mentions in file writes and descriptions.
function invokedScripts(raw: string): string[] {
  let command: unknown;
  try { command = JSON.parse(raw)?.command; } catch { return []; }
  if (typeof command !== 'string') return [];
  const invoked = /(?:^|[;&|\n])\s*(?:(?:[\w./-]+\/)?(?:node|tsx|python[\d.]*|ruby|bash|sh|sqlite3)(?:\s+--?[\w=-]+)*\s+|\.[/])["']?(?:[\w.-]+\/)*([\w.-]+\.(?:[cm]?[jt]s|py|rb|sql|sh))\b/g;
  return [...command.matchAll(invoked)].map(m => m[1]);
}

export function extractTelemetry(result: RunResult, elapsedMs: number) {
  let turns = 0, steps = 0, inputTokens = 0, outputTokens = 0, usageEvents = 0;
  const toolCalls: Record<string, number> = {};
  const calls = new Map<string, {
    name: string; step: number; failed?: boolean; referencesPrecedent: boolean; scriptNames: string[];
  }>();
  const text: string[] = [];
  for (const event of result.events) {
    if (event.type === 'turn/start') turns++;
    if (event.type === 'step/start') steps++;
    if (event.type === 'tool/call') {
      const { name, step, callId, arguments: args } = event.data;
      toolCalls[name] = (toolCalls[name] ?? 0) + 1;
      const scriptNames = name === 'bash' ? invokedScripts(args) : [];
      calls.set(callId,{ name, step, scriptNames, referencesPrecedent: /precedents[\/\\]/.test(args) });
    }
    if (event.type === 'tool/result') {
      const call = calls.get(event.data.message.toolCallId);
      if (call) {
        const failedShell = call.name === 'bash' && event.data.message.content.some(b =>
          b.type === 'text' && /\[(exit code: [1-9]|killed by signal:|timed out after|stopped:)/.test(b.text));
        call.failed = !!event.data.message.isError || failedShell;
      }
    }
    if (event.type === 'assistant/message') {
      const { usage, message } = event.data;
      if (usage) {
        usageEvents++;
        inputTokens += usage.inputTokens;
        outputTokens += usage.outputTokens;
      }
      if (message.content.some(b => b.type === 'tool-call')) continue;
      const segment = message.content.map(b => b.type === 'text' ? b.text : '').join('').trim();
      if (segment && segment !== text.at(-1)) text.push(segment);
    }
  }
  return {
    elapsedMs, turns, steps, toolCalls, calls: [...calls.values()], usageEvents,
    inputTokens: usageEvents ? inputTokens : null, outputTokens: usageEvents ? outputTokens : null,
    finishReason: result.finishReason, finalText: text.join('\n\n') || result.finalResponse,
  };
}

export interface ProgressMilestone {
  stage: 'starting' | 'running' | 'completed';
  step: number;
  toolSummary: Record<string, number>;
  elapsedMs: number;
}

export interface DshRunInput {
  prompt: string;
  endpoint: RuntimeEndpoint;
  env?: NodeJS.ProcessEnv;
  skillsDir?: string;
  readonlyPaths?: string[];
  timeoutMs?: number;
  onProgress?: (milestone: ProgressMilestone) => void;
}

export class DshRunner {
  constructor(private readonly sessions: SessionManager, private readonly driver?: IsolationDriver) {}

  runHotChat(input: DshRunInput) { return this.#run(input, 'hot-chat'); }
  runIsolatedLab(input: DshRunInput) { return this.#run(input, 'lab'); }

  async #run(input: DshRunInput, mode: RuntimeMode) {
    const { endpoint } = input;
    if (endpoint.mode !== mode) throw Error('TURN_MODE_MISMATCH');
    return this.sessions.runExclusive(endpoint.binding, mode, paths => this.#launch(input, paths));
  }

  async #launch(input: DshRunInput, paths: SessionPaths) {
    const { workspace, sessionId, sessionHome, mode } = paths;
    const { endpoint, onProgress } = input;
    if (workspace !== endpoint.workspace) throw Error('TRUST_DOMAIN_ISOLATION_VIOLATION');
    if (endpoint.binding.exp * 1000 <= Date.now()) throw Error('EXPIRED_TURN_TOKEN');
    const link = join(workspace, 'AGENTS.md');
    if (!lstatSync(link, { throwIfNoEntry: false })) symlinkSync(instructions, link);
    if (realpathSync(link) !== realpathSync(instructions)) throw Error('INVALID_AGENT_INSTRUCTIONS');

    const source = input.env ?? process.env;
    const env = workerEnv({ ...paths, ...endpoint, env: source, skillsDir: input.skillsDir });
    const patches = [join(profiles, mode + '.patch.yml')];
    if (source.provider === 'openai-compatible') {
      if (!env.model || !env.DEEPSEEK_BASE_URL || !env.DEEPSEEK_API_KEY) throw Error('INCOMPLETE_MODEL_ROUTE');
      patches.push(join(profiles, 'openai-compatible.patch.yml'));
    }
    const reasoningEffort = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
      .optional().parse(env.BOT_REASONING_EFFORT) as DeepSeekHarnessOptions['reasoningEffort'];
    const maxTokens = env.BOT_MAX_TOKENS ? z.int().positive().parse(Number(env.BOT_MAX_TOKENS)) : undefined;
    const timeoutMs = z.int().positive().max(2_147_483_647).parse(input.timeoutMs ?? (mode === 'lab' ? 1_800_000 : 60_000));
    const start = Date.now();
    let step = 0, last = 0;
    const toolSummary: Record<string, number> = {};
    function emit(stage: ProgressMilestone['stage']) {
      const now = Date.now();
      if (!onProgress || (stage === 'running' && now - last < 1500)) return;
      last = now;
      onProgress({ stage, step, toolSummary: { ...toolSummary }, elapsedMs: now - start });
    }
    emit('starting');
    const launch = mode === 'lab' ? (this.driver ?? selectIsolationDriver()).prepareLaunch({
      ...paths, patches, instructions, skillsDir: env.BOT_SKILLS_DIR,
      caCerts: [env.NODE_EXTRA_CA_CERTS, env.SSL_CERT_FILE].filter((p): p is string => !!p),
      readonlyPaths: [...endpoint.readonlyPaths, ...input.readonlyPaths ?? []],
    }) : undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      await using harness = new DeepSeekHarness({
        profile: 'sdk', cwd: workspace, processCwd: workspace, dshHome: sessionHome, dshBin: launch?.dshBin,
        patches: [...patches, ...launch?.extraPatches ?? []], env: { ...env, ...launch?.envOverrides },
        provider: source.provider, model: env.model, reasoningEffort, maxTokens,
        initializeTimeoutMs: Math.min(60_000, timeoutMs), requestTimeoutMs: timeoutMs,
        shutdownTimeoutMs: 500, disposeEofGraceMs: 500, disposeGraceMs: 1_000,
      });
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('DSH_TIMEOUT')), Math.max(1, timeoutMs - (Date.now() - start)));
      });
      async function run() {
        const session = hasPersistedSession(sessionHome, sessionId)
          ? await harness.resumeSession(sessionId) : harness.session(sessionId);
        return session.run(input.prompt, {
          onNotification(message) {
            if (message.method !== 'session.event' || message.params.sessionId !== sessionId) return;
            const event = validatedSessionEvent(message.params.event);
            if (event.type === 'step/start') step++;
            else if (event.type === 'tool/call') {
              const name = event.data.name;
              toolSummary[name] = (toolSummary[name] ?? 0) + 1;
            } else return;
            emit('running');
          },
        });
      }
      const result = await Promise.race([run(), deadline]);
      if (result.finishReason !== 'completed') throw Error('DSH_INCOMPLETE: ' + result.finishReason);
      emit('completed');
      return extractTelemetry(result, Date.now() - start);
    } finally {
      clearTimeout(timer);
      launch?.cleanup();
    }
  }
}
