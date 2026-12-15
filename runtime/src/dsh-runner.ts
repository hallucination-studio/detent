import { DeepSeekHarness, validatedSessionEvent, type DeepSeekHarnessOptions, type RunResult } from '@deepseek-ai/dsh-sdk-client';
import { existsSync, lstatSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { selectIsolationDriver, type IsolationDriver } from './isolation/index.js';
import type { RuntimeEndpoint } from './mcp-server.js';
import { emitTiming, safeReasonCode } from './telemetry.js';
import { assertCleanSession, hasPersistedSession, sessionKey, SessionManager,
  type RuntimeMode, type SessionPaths } from './sessions.js';

const sourceDir = fileURLToPath(new URL('../../dsh/', import.meta.url));
const profiles = realpathSync(existsSync(sourceDir) ? sourceDir : fileURLToPath(new URL('../../../dsh/', import.meta.url)));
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
  if (source.BOT_MODEL_COMPAT !== undefined) clean.BOT_MODEL_COMPAT = z.literal('dashscope').parse(source.BOT_MODEL_COMPAT);
  const skills = input.skillsDir ?? source.BOT_SKILLS_DIR;
  if (skills) clean.BOT_SKILLS_DIR = skills;
  return clean;
}

export class DshIncompleteError extends Error {
  readonly finishReason: string | null;
  readonly code?: string;
  readonly status?: number;
  readonly requestId?: string;
  readonly safeDetail?: string;

  constructor(result: RunResult, secrets: readonly (string | undefined)[] = []) {
    const reason = result.events.findLast(e => e.type === 'turn/end')?.data.reason;
    const failure = reason?.kind === 'error' ? reason.error : undefined;
    const sensitive = [...secrets, process.env.DEEPSEEK_API_KEY, process.env.BOT_TURN_TOKEN];
    function clean(value: string) {
      for (const secret of sensitive) if (secret) value = value.replaceAll(secret, '[redacted]');
      return value.replace(/\b(?:Bearer|Basic)\s+[^\s"',]+/gi, '[redacted]')
        .replace(/\b[\w-]{0,64}(?:token|password|secret|api[_-]?key|authorization|cookie)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,]+)/gi, '[redacted]')
        .replace(/\b(?:sk-|glpat-|gh[pousr]_|eyJ)[\w.-]+|https?:\/\/\S+|\b[\w-]{40,}\b/g, '[redacted]')
        .replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
    }
    const identifier = (value?: string) => value && /^[\w.-]{1,128}$/.test(value) && clean(value) === value ? value : undefined;
    const finish = result.finishReason === null ? null : identifier(result.finishReason) ?? 'unknown';
    const code = identifier(failure?.code);
    const status = typeof failure?.status === 'number' && Number.isInteger(failure.status) ? failure.status : undefined;
    const detail = failure?.message ? clean(failure.message).slice(0, 256) : undefined;
    const facts = [code, status !== undefined && 'HTTP ' + status].filter(Boolean).join(' ');
    super('DSH_INCOMPLETE: ' + finish + (facts ? ' [' + facts + ']' : '') + (detail ? ' ' + detail : ''));
    this.name = 'DshIncompleteError';
    this.finishReason = finish;
    this.code = code;
    this.status = status;
    this.requestId = identifier(failure?.requestId);
    this.safeDetail = detail;
  }
}

export function parseShellToolFailure(output: string): boolean {
  const lines = output.trimEnd().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const marker = /^\[(?:exit code: (\d+)|killed by signal: [^\]]+|timed out after \d+ms|stopped: [^\]]+)\]$/.exec(lines[i]);
    if (!marker) break;
    if (marker[1] === undefined || Number(marker[1]) !== 0) return true;
  }
  return false;
}

interface DshPhases {
  prepareLaunchMs?: number;
  harnessInitMs?: number;
  firstEventMs?: number;
  turnMs?: number;
  subagentWaitMs: number;
  fruitlessWaits: number;
  activeSubagents: number;
  peakActiveSubagents: number;
}

export function extractTelemetry(result: RunResult, elapsedMs: number, phases?: DshPhases) {
  let turns = 0, steps = 0, inputTokens = 0, outputTokens = 0, usageEvents = 0;
  let cacheReadTokens: number | null = null, cacheWriteTokens: number | null = null;
  const toolCalls: Record<string, number> = {};
  const calls = new Map<string, {
    name: string; step: number; failed?: boolean; referencesPrecedent: boolean;
  }>();
  const text: string[] = [];
  for (const event of result.events) {
    if (event.type === 'turn/start') turns++;
    if (event.type === 'step/start') steps++;
    if (event.type === 'tool/call') {
      const { name, step, callId, arguments: args } = event.data;
      toolCalls[name] = (toolCalls[name] ?? 0) + 1;
      calls.set(callId, { name, step, referencesPrecedent: /precedents[\/\\]/.test(args) });
    }
    if (event.type === 'tool/result') {
      const call = calls.get(event.data.message.toolCallId);
      if (call) {
        const failedShell = call.name === 'bash' && parseShellToolFailure(
          event.data.message.content.map(b => b.type === 'text' ? b.text : '').join(''));
        call.failed = !!event.data.message.isError || failedShell;
      }
    }
    if (event.type === 'assistant/message') {
      const { usage, message } = event.data;
      if (usage) {
        usageEvents++;
        inputTokens += usage.inputTokens;
        outputTokens += usage.outputTokens;
        if (usage.cacheReadTokens !== undefined) cacheReadTokens = (cacheReadTokens ?? 0) + usage.cacheReadTokens;
        if (usage.cacheWriteTokens !== undefined) cacheWriteTokens = (cacheWriteTokens ?? 0) + usage.cacheWriteTokens;
      }
      if (message.content.some(b => b.type === 'tool-call')) continue;
      const segment = message.content.map(b => b.type === 'text' ? b.text : '').join('').trim();
      if (segment && segment !== text.at(-1)) text.push(segment);
    }
  }
  return {
    ...phases, elapsedMs, turns, steps, toolCalls, calls: [...calls.values()], usageEvents,
    inputTokens: usageEvents ? inputTokens : null, outputTokens: usageEvents ? outputTokens : null,
    cacheReadTokens, cacheWriteTokens,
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
  onTiming?: (metric: DshPhases & { event: 'dsh_timing'; timestamp: string; reasonCode?: string }) => void;
  prompt: string;
  endpoint: RuntimeEndpoint;
  session?: SessionPaths;
  env?: NodeJS.ProcessEnv;
  skillsDir?: string;
  readonlyPaths?: string[];
  timeoutMs?: number;
  fruitlessWaitMs?: number;
  onProgress?: (milestone: ProgressMilestone) => void;
  onResult?: (result: RunResult) => void;
}

export class DshRunner {
  constructor(private readonly sessions: SessionManager, private readonly driver?: IsolationDriver) {}

  runHotChat(input: DshRunInput) { return this.#run(input, 'hot-chat'); }
  runIsolatedLab(input: DshRunInput) { return this.#run(input, 'lab'); }

  async #run(input: DshRunInput, mode: RuntimeMode) {
    const phases: DshPhases = { subagentWaitMs: 0, fruitlessWaits: 0, activeSubagents: 0, peakActiveSubagents: 0 };
    let reasonCode: string | undefined;
    try {
      return await this.#withSession(input, mode, phases);
    } catch (error) {
      reasonCode = safeReasonCode(error);
      throw error;
    } finally {
      emitTiming({ event: 'dsh_timing' as const, timestamp: new Date().toISOString(), ...phases, reasonCode }, input.onTiming);
    }
  }

  async #withSession(input: DshRunInput, mode: RuntimeMode, phases: DshPhases) {
    const { endpoint } = input;
    if (endpoint.mode !== mode) throw Error('TURN_MODE_MISMATCH');
    if (endpoint.binding.exp * 1000 <= Date.now()) throw Error('EXPIRED_TURN_TOKEN');
    if (input.session) {
      if (input.session.mode !== mode) throw Error('TURN_MODE_MISMATCH');
      if (input.session.workspace !== endpoint.workspace || input.session.sessionId !== sessionKey(endpoint.binding))
        throw Error('TRUST_DOMAIN_ISOLATION_VIOLATION');
      return this.#launch(input, input.session, phases);
    }
    return this.sessions.runExclusive(endpoint.binding, mode, session => this.#launch(input, session, phases));
  }

  async #launch(input: DshRunInput, paths: SessionPaths, phases: DshPhases) {
    const { workspace, sessionId, sessionHome, mode } = paths;
    const { endpoint, onProgress } = input;
    assertCleanSession(paths);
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
    const hot = mode === 'hot-chat';
    const reasoningEffort = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
      .optional().parse(env.BOT_REASONING_EFFORT ?? (hot ? 'low' : undefined)) as DeepSeekHarnessOptions['reasoningEffort'];
    const maxTokens = env.BOT_MAX_TOKENS ? z.int().positive().parse(Number(env.BOT_MAX_TOKENS)) : hot ? 2048 : undefined;
    const fruitlessWaitMs = z.int().positive().max(2_147_483_647).parse(input.fruitlessWaitMs ?? 2_500);
    const requestedMs = z.int().positive().max(2_147_483_647).parse(input.timeoutMs ?? (mode === 'lab' ? 1_800_000 : 60_000));
    const headroom = hot && input.timeoutMs === undefined ? 20_000 : 0;
    const requestedDeadline = Date.now() + requestedMs + headroom;
    const start = performance.now();
    let step = 0, last = 0;
    const toolSummary: Record<string, number> = {};
    function emit(stage: ProgressMilestone['stage']) {
      const now = performance.now();
      if (!onProgress || (stage === 'running' && now - last < 1500)) return;
      last = now;
      onProgress({ stage, step, toolSummary: { ...toolSummary }, elapsedMs: now - start });
    }
    emit('starting');
    const prepare = performance.now();
    let launch: ReturnType<IsolationDriver['prepareLaunch']> | undefined;
    try {
      if (mode === 'lab') launch = (this.driver ?? selectIsolationDriver()).prepareLaunch({
        ...paths, patches, instructions, skillsDir: env.BOT_SKILLS_DIR,
        caCerts: [env.NODE_EXTRA_CA_CERTS, env.SSL_CERT_FILE].filter((p): p is string => !!p),
        readonlyPaths: [...endpoint.readonlyPaths, ...input.readonlyPaths ?? []],
      });
    } finally { phases.prepareLaunchMs = performance.now() - prepare; }
    let timer: NodeJS.Timeout | undefined;
    const spinAbort = Promise.withResolvers<never>();
    let spinTimer: NodeJS.Timeout | undefined;
    const abortSpin = () => spinAbort.reject(Error('DSH_SPIN_ABORTED'));
    const active = new Set<string>();
    const waits = new Map<string, number>();
    try {
      const now = Date.now();
      const expires = endpoint.binding.exp * 1000;
      const guard = (at: number) => expires - at > 4_000 ? expires - 2_000 : expires;
      if (expires <= now) throw Error('EXPIRED_TURN_TOKEN');
      let deadlineAt = Math.min(requestedDeadline, guard(now));
      const timeoutMs = deadlineAt - now;
      if (timeoutMs <= 0) throw Error('DSH_TIMEOUT');
      let runStart: number | undefined, turnStart: number | undefined;
      const childEnv = { ...env, ...launch?.envOverrides };
      if (hot && source.provider === 'openai-compatible' && !env.BOT_REASONING_EFFORT)
        childEnv.BOT_REASONING_EFFORT = reasoningEffort;
      const init = performance.now();
      await using harness = new DeepSeekHarness({
        profile: 'sdk', cwd: workspace, processCwd: workspace, dshHome: sessionHome, dshBin: launch?.dshBin,
        patches: [...patches, ...launch?.extraPatches ?? []], env: childEnv,
        provider: source.provider, model: env.model, reasoningEffort, maxTokens,
        initializeTimeoutMs: Math.min(60_000, timeoutMs), requestTimeoutMs: timeoutMs,
        shutdownTimeoutMs: 500, disposeEofGraceMs: 500, disposeGraceMs: 1_000,
      });
      const deadline = Promise.withResolvers<never>();
      function armDeadline() {
        clearTimeout(timer);
        const delay = deadlineAt - Date.now();
        if (delay <= 0) deadline.reject(Error('DSH_TIMEOUT'));
        else timer = setTimeout(() => deadline.reject(Error('DSH_TIMEOUT')), delay);
      }
      armDeadline();
      let finished = false;
      async function run() {
        const persisted = hasPersistedSession(sessionHome, sessionId);
        const session = persisted ? await harness.resumeSession(sessionId) : harness.session(sessionId);
        if (persisted) await session.setWorkingDirectory(workspace);
        runStart = performance.now();
        return session.run(input.prompt, {
          onNotification(message) {
            if (finished) return;
            if (message.method === 'subagent.started' || message.method === 'subagent.finished') {
              const child = message.params.childSessionId;
              if (typeof child !== 'string') return;
              if (message.method === 'subagent.started') {
                active.add(child);
                clearTimeout(spinTimer);
              } else active.delete(child);
              phases.activeSubagents = active.size;
              phases.peakActiveSubagents = Math.max(phases.peakActiveSubagents, active.size);
              return;
            }
            if (message.method !== 'session.event' || message.params.sessionId !== sessionId) return;
            const now = performance.now();
            phases.firstEventMs ??= now - init;
            const event = validatedSessionEvent(message.params.event);
            if (event.type === 'turn/start' && turnStart === undefined) {
              turnStart = now;
              if (headroom) {
                const at = Date.now();
                deadlineAt = Math.min(deadlineAt, at + requestedMs, guard(at));
                armDeadline();
              }
            } else if (event.type === 'step/start') step++;
            else if (event.type === 'tool/call') {
              const name = event.data.name;
              if (name === 'wait_agent') {
                waits.set(event.data.callId, now);
                if (hot) {
                  if (!active.size) phases.fruitlessWaits++;
                  if (phases.fruitlessWaits >= 2 || deadlineAt - Date.now() < 10_000) abortSpin();
                  else if (!active.size) spinTimer = setTimeout(abortSpin, fruitlessWaitMs);
                }
              }
              toolSummary[name] = (toolSummary[name] ?? 0) + 1;
            } else if (event.type === 'tool/result') {
              const id = event.data.message.toolCallId;
              const since = waits.get(id);
              if (since !== undefined) {
                clearTimeout(spinTimer);
                phases.subagentWaitMs += now - since;
                waits.delete(id);
              }
              return;
            } else return;
            emit('running');
          },
        });
      }
      const result = await Promise.race([run(), deadline.promise, spinAbort.promise]).finally(() => {
        finished = true;
        clearTimeout(timer);
        clearTimeout(spinTimer);
        const end = performance.now();
        const boundary = turnStart ?? runStart;
        phases.harnessInitMs = (boundary ?? end) - init;
        if (boundary !== undefined) phases.turnMs = end - boundary;
        for (const since of waits.values()) phases.subagentWaitMs += end - since;
      });
      input.onResult?.(result);
      if (result.finishReason !== 'completed') throw new DshIncompleteError(result, [env.DEEPSEEK_API_KEY, endpoint.token]);
      emit('completed');
      return extractTelemetry(result, performance.now() - start, phases);
    } finally {
      clearTimeout(timer);
      clearTimeout(spinTimer);
      launch?.cleanup();
    }
  }
}
