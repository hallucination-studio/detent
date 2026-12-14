import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { expect, it } from 'vitest';
import { buildDiagnosticTrace } from '../live-diagnostics.js';

const scrub = (s: string) => s.replaceAll('SECRET', '<hidden>');
const event = (type: string, time: number, fields: object = {}) => ({
  type, time, data: { turn: 1, step: 1, ...fields },
});
const notify = (sessionId: string, event: unknown) => ({ method: 'session.event', params: { sessionId, event } });
const error = { code: 'UPSTREAM', message: 'SECRET failure', nested: { SECRET: ['SECRET'] } };

it('records six failed attempts, both retry transitions and full wait without inventing usage', () => {
  const events = [event('step/start', 100)];
  for (let n = 0; n < 6; n++) {
    const time = 110 + n * 100;
    events.push(event('assistant/attempt', time, { stream: [{ type: 'chunk', chunk: { text: 'SECRET' } }] }));
    if (n === 5) break;
    events.push(event('llm/retry', time + 1, { retry: n + 1, retryId: 'SECRET', failure: error, delayMs: 50 }),
      event('llm/retry-started', time + 51, { retry: n + 1, retryId: 'SECRET' }));
  }
  events.push(event('step/end', 620), event('turn/end', 625, { reason: { kind: 'error', error } }));
  const trace = buildDiagnosticTrace({ sessionId: 'root', events, notifications: [] } as unknown as RunResult, scrub);
  expect(trace.sessions[0]).toMatchObject({ attemptCount: 6, retryCount: 5, retryStartedCount: 5, llmMs: 520,
    steps: [{ stepMs: 520, llmMs: 520, attempts: 6, usage: null, inputTokens: null, outputTokens: null,
      cacheReadTokens: null, cacheWriteTokens: null }],
    turnEnds: [{ reason: { kind: 'error', error: { message: '<hidden> failure' } } }] });
  expect(trace.sessions[0].retries).toHaveLength(10);
  expect(trace.sessions[0].attempts[0].stream).toEqual([{ type: 'chunk', chunk: { text: '<hidden>' } }]);
  expect(JSON.stringify(trace)).not.toContain('SECRET');
  expect(trace.frictionSummary.sessions[0]).toMatchObject({ retryCount: 5, inputTokens: null });
  const interrupted = events.filter(e => e.type !== 'step/end');
  const fallback = buildDiagnosticTrace({ sessionId: 'root', events: interrupted } as unknown as RunResult, scrub);
  expect(fallback.sessions[0].steps[0]).toMatchObject({ stepMs: 525, llmMs: 525, usage: null });
});

it('separates concurrent tool span from sum, preserves cache counters and keeps details out of the summary', () => {
  const usage = { inputTokens: 9, outputTokens: 17, cacheReadTokens: 220, cacheWriteTokens: 33 };
  const reasoning = 'full reasoning ' + 'detail '.repeat(500);
  const events = [
    event('step/start', 0),
    event('assistant/message', 40, { usage, message: { content: [
      { type: 'reasoning', text: reasoning + 'SECRET' }, { type: 'text', text: 'SECRET response' },
    ] } }),
    event('tool/call', 40, { callId: 'a', name: 'bash', arguments: '{"command":"SECRET"}' }),
    event('tool/call', 50, { callId: 'SECRET-b', name: 'SECRET-tool', arguments: '{}' }),
    event('tool/result', 110, { message: { toolCallId: 'SECRET-b', isError: true, content: [] }, error }),
    event('tool/result', 120, { message: { toolCallId: 'a', content: [
      { type: 'text', text: 'SECRET\n[exit code: 1]\nordinary output' },
    ] }, meta: { cwd: '/SECRET' } }),
    event('step/end', 140),
  ];
  const raw = { sessionId: 'root', events, notifications: [
    ...events.map(e => notify('root', e)),
    notify('SECRET-child', event('step/start', 70)),
    notify('SECRET-child', event('turn/end', 80, { reason: { kind: 'error', error } })),
    notify('grandchild', event('step/start', 72)),
    { method: 'other', params: { sessionId: 'other', event: events[0] } },
  ] } as unknown as RunResult;
  const trace = buildDiagnosticTrace(raw, scrub);
  expect(trace.sessions.map(s => s.sessionId)).toEqual(['root', '<hidden>-child', 'grandchild']);
  expect(trace.sessions[1]).toMatchObject({ isRoot: false, llmMs: 10 });
  expect(trace.sessions[0]).toMatchObject({ ...usage, isRoot: true, llmMs: 40, toolMs: 140, toolSpanMs: 80,
    failedTools: 1, stepCount: 1 });
  expect(trace.sessions[0].steps[0]).toMatchObject({ ...usage, reasoning: reasoning + '<hidden>', tools: [
    { durationMs: 80, failed: false, meta: { cwd: '/<hidden>' }, resultPreview: expect.stringContaining('<hidden>') },
    { durationMs: 60, failed: true, error: { message: '<hidden> failure' } },
  ] });
  expect(JSON.stringify(trace)).not.toContain('SECRET');
  expect(JSON.stringify(trace.frictionSummary)).not.toMatch(/reasoning|response|arguments|resultPreview|failure|ordinary output/);
});
