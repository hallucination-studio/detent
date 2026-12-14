import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { parseShellToolFailure } from '../runtime/src/dsh-runner.js';

// Plugins can emit session.event notifications beyond the core SDK event map.
type Event = RunResult['events'][number] | {
  type: 'llm/retry' | 'llm/retry-started';
  time: number;
  data: { turn: number; step: number; retryId: string; retry: number };
};
type Usage = Extract<Event, { type: 'assistant/message' }>['data']['usage'];
interface Tool {
  name: string;
  callId: string;
  arguments: string;
  startMs: number;
  endMs?: number;
  durationMs?: number;
  failed?: boolean;
  meta?: { cwd: string };
  resultPreview?: string;
  error?: unknown;
}
interface Step {
  turn: number;
  step: number;
  startMs?: number;
  assistantMs?: number;
  endMs?: number;
  attempts: number;
  usage: Usage | null;
  reasoning: string;
  text: string;
  tools: Tool[];
}

function timing(step: Step) {
  const { startMs, endMs, assistantMs, tools, usage } = step;
  const waitEnd = assistantMs ?? endMs;
  const completed = tools.filter(t => t.endMs !== undefined);
  return {
    ...step,
    stepMs: startMs !== undefined && endMs !== undefined ? endMs - startMs : null,
    llmMs: startMs !== undefined && waitEnd !== undefined ? waitEnd - startMs : null,
    toolMs: completed.reduce((n, t) => n + t.durationMs!, 0),
    toolSpanMs: completed.length
      ? Math.max(...completed.map(t => t.endMs!)) - Math.min(...completed.map(t => t.startMs)) : 0,
    inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null,
    cacheReadTokens: usage?.cacheReadTokens ?? null, cacheWriteTokens: usage?.cacheWriteTokens ?? null,
  };
}

export function buildDiagnosticTrace(raw: RunResult, scrub: (s: string) => string) {
  function clean(value: unknown): unknown {
    if (typeof value === 'string') return scrub(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), clean(v)]));
    return value;
  }
  const bySession = new Map<string, Event[]>();
  for (const { method, params } of raw.notifications ?? []) {
    if (method !== 'session.event' || typeof params.sessionId !== 'string' || !params.event) continue;
    const events = bySession.get(params.sessionId) ?? [];
    events.push(params.event as Event);
    bySession.set(params.sessionId, events);
  }
  if (!bySession.has(raw.sessionId)) bySession.set(raw.sessionId, raw.events);

  const sessions = [...bySession].map(([id, events]) => {
    const stepsById = new Map<string, Step>();
    const calls = new Map<string, Tool>();
    const stepOf = ({ turn, step }: { turn: number; step: number }) => {
      const key = turn + ':' + step;
      let value = stepsById.get(key);
      if (!value) {
        value = { turn, step, attempts: 0, usage: null, reasoning: '', text: '', tools: [] };
        stepsById.set(key, value);
      }
      return value;
    };
    const turnEnds = [];
    const retries = [];
    const attempts = [];
    for (const event of events) {
      const { type, time, data } = event;
      if (type === 'step/start') stepOf(data).startMs = time;
      else if (type === 'step/end') stepOf(data).endMs = time;
      else if (type === 'turn/end') {
        for (const step of stepsById.values())
          if (step.turn === data.turn && step.endMs === undefined) step.endMs = time;
        turnEnds.push({ turn: data.turn, time, reason: clean(data.reason) });
      } else if (type === 'llm/retry' || type === 'llm/retry-started') {
        retries.push({ type, time, turn: data.turn, step: data.step, data: clean(data) });
      } else if (type === 'assistant/attempt') {
        stepOf(data).attempts++;
        attempts.push({ turn: data.turn, step: data.step, time, stream: clean(data.stream) });
      } else if (type === 'assistant/message') {
        const step = stepOf(data);
        step.assistantMs = time;
        step.usage = data.usage ? clean(data.usage) as Usage : null;
        for (const block of data.message.content) {
          if (block.type === 'reasoning' || block.type === 'text')
            step[block.type] += (step[block.type] ? '\n' : '') + scrub(block.text);
        }
      } else if (type === 'tool/call') {
        const tool: Tool = { name: scrub(data.name), callId: scrub(data.callId),
          arguments: scrub(data.arguments), startMs: time };
        calls.set(data.callId, tool);
        stepOf(data).tools.push(tool);
      } else if (type === 'tool/result') {
        const tool = calls.get(data.message.toolCallId);
        if (!tool) continue;
        const output = data.message.content.map(b => b.type === 'text' ? b.text : '').join('');
        tool.endMs = time;
        tool.durationMs = time - tool.startMs;
        tool.failed = !!data.message.isError || !!data.error || (tool.name === 'bash' && parseShellToolFailure(output));
        tool.resultPreview = scrub(output).slice(0, 1500);
        if (data.error) tool.error = clean(data.error);
        const meta = data.meta;
        if (meta && typeof meta === 'object' && 'cwd' in meta && typeof meta.cwd === 'string')
          tool.meta = { cwd: scrub(meta.cwd) };
      }
    }
    const steps = [...stepsById.values()].map(timing);
    const total = (key: 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'llmMs') =>
      steps.some(s => s[key] !== null) ? steps.reduce((n, s) => n + (s[key] ?? 0), 0) : null;
    return {
      sessionId: scrub(id), isRoot: id === raw.sessionId,
      wallMs: events.length ? events.at(-1)!.time - events[0].time : 0,
      turns: new Set(steps.map(s => s.turn)).size, stepCount: steps.length,
      llmMs: total('llmMs'), toolMs: steps.reduce((n, s) => n + s.toolMs, 0),
      toolSpanMs: steps.reduce((n, s) => n + s.toolSpanMs, 0),
      inputTokens: total('inputTokens'), outputTokens: total('outputTokens'),
      cacheReadTokens: total('cacheReadTokens'), cacheWriteTokens: total('cacheWriteTokens'),
      failedTools: steps.flatMap(s => s.tools).filter(t => t.failed).length,
      attemptCount: attempts.length, retryCount: retries.filter(r => r.type === 'llm/retry').length,
      retryStartedCount: retries.filter(r => r.type === 'llm/retry-started').length,
      turnEnds, retries, attempts, steps,
    };
  });
  const tools = new Map<string, { name: string; calls: number; failed: number; totalMs: number; maxMs: number }>();
  for (const session of sessions) for (const step of session.steps) for (const tool of step.tools) {
    const entry = tools.get(tool.name) ?? { name: tool.name, calls: 0, failed: 0, totalMs: 0, maxMs: 0 };
    entry.calls++;
    if (tool.failed) entry.failed++;
    entry.totalMs += tool.durationMs ?? 0;
    entry.maxMs = Math.max(entry.maxMs, tool.durationMs ?? 0);
    tools.set(tool.name, entry);
  }
  const frictionSummary = {
    sessions: sessions.map(({ turnEnds, retries, attempts, steps, ...counts }) => counts),
    toolBreakdown: [...tools.values()].sort((a, b) => b.totalMs - a.totalMs),
    topSlowestSteps: sessions.flatMap(({ sessionId, steps }) => steps.map(
      ({ turn, step, stepMs, llmMs, toolMs, toolSpanMs, attempts, outputTokens }) =>
        ({ sessionId, turn, step, stepMs, llmMs, toolMs, toolSpanMs, attempts, outputTokens })))
      .sort((a, b) => (b.stepMs ?? 0) - (a.stepMs ?? 0)).slice(0, 15),
  };
  return { rootSessionId: scrub(raw.sessionId), frictionSummary, sessions };
}
