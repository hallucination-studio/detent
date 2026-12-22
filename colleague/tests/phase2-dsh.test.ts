import { expect, it, vi } from 'vitest';
import { apply, Review } from '../engineering/completion.ts';
import { projectPublicActivity } from '../../runtime/src/runtime/bridge.ts';

const at = (n: number) => new Date(n * 1000).toISOString();
const receipt = (n: number) => ({ status: 'confirmed', executedAt: at(n) });
const read = (n: number) => ({ outcome: 'executed', tier: 'AUTO', read: true, status: 200, observedAt: at(n) });
function bash(review: Review, data: unknown, exitCode = 0) {
  review.record('bash', { command: 'detent status D-1234ABCD' }, { exitCode, stdout: { text: JSON.stringify(data) } }, '');
}

it('steers once for an auto-approved receipt with only stale reads, preserving the newest mutation', () => {
  const review = new Review();
  bash(review, read(1));
  bash(review, { outcome: 'gated', autoApproved: true, receipt: receipt(4) });
  bash(review, receipt(2));
  bash(review, read(3));
  expect(review.next()).toContain('detent');
  expect(review.next()).toBeUndefined();
  bash(review, receipt(5));
  expect(review.next()).toContain('尚未验证');
  bash(review, receipt(6));
  expect(review.next()).toBeUndefined();
});

it.each([read(4), read(5), { lastReadAt: at(4), readCount: 1 }])('accepts a read at or after the mutation (%j)', data => {
  const review = new Review();
  review.record('bash', {}, { exitCode: 0 }, 'log\n' + JSON.stringify(receipt(4), null, 2) + '\n' + JSON.stringify(data));
  bash(review, read(2));
  expect(review.next()).toBeUndefined();
});

it('ignores unrelated output, nested payloads, denied requests and unsuccessful reads', () => {
  const review = new Review();
  bash(review, { outcome: 'gated', proposal: { id: 'D-1234ABCD' } });
  bash(review, { status: 'failed', executedAt: at(1) });
  bash(review, { ...read(1), data: receipt(2) });
  expect(review.next()).toBeUndefined();
  bash(review, receipt(3));
  bash(review, { ...read(4), status: 500 });
  bash(review, { outcome: 'denied', lastReadAt: at(4) });
  bash(review, read(4), 1);
  review.record('read', {}, {}, JSON.stringify(read(4)));
  review.recordMessage(JSON.stringify(read(4)));
  expect(review.next()).toContain('detent');
});

it('keeps local verification and live readback independent', () => {
  const review = new Review();
  review.record('edit', {}, {}, '');
  bash(review, receipt(4));
  bash(review, read(5));
  expect(review.next()).toContain('修改');
  review.record('bash', { command: 'npm test' }, { exitCode: 0, stdout: 'ok' }, '');
  bash(review, receipt(6));
  expect(review.next()).toContain('现场');
});

it('handles a confirmed continuation at pre-step and isolates agents and turns', async () => {
  const on = vi.fn();
  apply({ on, systemPrompt: { section: vi.fn() } } as unknown as Parameters<typeof apply>[0]);
  const hooks = Object.fromEntries(on.mock.calls);
  const agent = { steer: vi.fn() }, other = { steer: vi.fn() };
  const start = (turn: number, text: string, target = agent) => hooks['agent/pre-step']({
    agent: target, turn, messages: [{ content: [{ type: 'text', text }] }],
  }, vi.fn());
  const stop = (turn: number, target = agent) => hooks['agent/turn-stopping']({
    agent: target, turn, signal: AbortSignal.timeout(10_000),
  });
  await start(1, 'settled ' + JSON.stringify({ receipt: receipt(3) }));
  await start(1, 'hello', other);
  stop(1, other);
  expect(other.steer).not.toHaveBeenCalled();
  stop(1);
  stop(1);
  expect(agent.steer).toHaveBeenCalledOnce();
  await start(2, JSON.stringify(receipt(5)));
  hooks['tools/result']({ agent, name: 'bash', arguments: {} }, {
    value: { exitCode: 0, stdout: { text: JSON.stringify(read(6)) } }, content: [],
  });
  stop(2);
  expect(agent.steer).toHaveBeenCalledOnce();
});

it('projects only native tool phases', () => {
  for (const [name, phase] of Object.entries({ read: 'inspecting', edit: 'editing', bash: 'verifying' }))
    expect(projectPublicActivity([{ type: 'tool/call', name }], 0, 10)).toMatchObject({ phase, total: 1, elapsedMs: 10 });
});

it('recognizes confirmed execution fields in a continuation without trusting a read supplied by the user', () => {
  const review = new Review();
  review.recordMessage('status=confirmed executedAt=' + at(3));
  review.recordMessage(JSON.stringify({ lastReadAt: at(4) }));
  expect(review.next()).toContain('detent');
});
