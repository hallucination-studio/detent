import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query, type Options } from '@anthropic-ai/claude-agent-sdk';
import { expect, it, vi } from 'vitest';
import { StopTurn } from '../../core/src/orchestrator/turn-runtime.js';
import { setup } from '../../core/tests/inbox-fixture.js';
import { ClaudeCodeRunner } from '../src/runner.js';

vi.mock('../src/model-transport.js', () => ({ openModelTransport: async () => ({ url: 'http://model.invalid', close() {} }) }));
vi.mock('@anthropic-ai/claude-agent-sdk', async original => {
  const sdk = await original<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...sdk, query: vi.fn(({ options }: { options: Options }) => (async function* () {
    yield { type: 'result', subtype: 'success', session_id: options.sessionId ?? options.resume, result: 'ok' };
  })()) };
});

it('delivers busy comments through PostToolUse and starts a final follow-up under the same lease', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-inbox-'));
  try {
    const { config, repo, run, pod, other } = await setup(root);
    const s = await repo.getOrCreateSession(1, 5, 'review');
    const note = (id: string, comment: string) => other.handleUserIntent(1, 5, { type: 'PROMPT', userId: 1, username: 'dev', comment }, id);
    const sdk = new ClaudeCodeRunner(config);
    const owners: (string | null)[] = [];
    let hotOutput: unknown;
    let emptyOutput: unknown;
    run.mockImplementation(async t => {
      owners.push((await repo.getSession(s.id))!.lockedByPod);
      if (owners.length === 1) {
        await Promise.all([note('hot', 'private-key'), note('hot', 'duplicate')]);
        await sdk.run(t);
        const hook = vi.mocked(query).mock.lastCall![0].options!.hooks!.PostToolUse![0].hooks[0];
        const input = { hook_event_name: 'PostToolUse' as const, cwd: t.sandbox.workspaceRoot, transcript_path: '',
          session_id: t.session.agentSessionId!, tool_use_id: 'read', tool_name: 'Read', tool_input: {}, tool_response: 'ok' };
        hotOutput = await hook(input, undefined, { signal: t.controller.signal });
        emptyOutput = await hook(input, undefined, { signal: t.controller.signal });
        await note('late', 'last private-key');
      }
      return 'finished';
    });
    await pod.resumeSession(s.id, 'go', { permissionMode: 'default' });
    expect(hotOutput).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: '@dev: ***' } });
    expect(emptyOutput).toEqual({});
    expect(run.mock.calls.map(([t]) => t.prompt)).toEqual(['go', '@dev: last ***']);
    expect(owners).toEqual([expect.any(String), owners[0]]);
    expect(await repo.getSession(s.id)).toMatchObject({ status: 'IDLE', lockedByPod: null });
    expect(await readdir(config.ephemeralRoot)).toEqual(['.repo-cache']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps the SDK transport open for in-flight control replies when a turn is interrupted', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-interrupt-'));
  try {
    const { config, repo, run, pod } = await setup(root);
    const session = await repo.getOrCreateSession(1, 5, 'interrupt');
    const interrupt = vi.fn(async () => undefined);
    let transportAborted: boolean | undefined;
    run.mockImplementation(async turn => {
      const messages = Object.assign((async function* () {
        turn.controller.abort(new StopTurn());
        transportAborted = vi.mocked(query).mock.lastCall![0].options!.abortController!.signal.aborted;
      })(), { interrupt });
      vi.mocked(query, { partial: true }).mockReturnValueOnce(messages);
      return new ClaudeCodeRunner(config).run(turn);
    });
    await pod.resumeSession(session.id, 'start');
    expect(interrupt).toHaveBeenCalledOnce();
    expect(transportAborted).toBe(false);
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE', lockedByPod: null });
  } finally { await rm(root, { recursive: true, force: true }); }
});
