import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools';
import { expect, it, vi } from 'vitest';
import { apply, Review } from '../engineering/completion.ts';
import { apply as learning } from '../engineering/learning.ts';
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

it('names only the latest confirmed change and separates pending, canceled and auto-approved proposals', () => {
  const review = new Review();
  review.recordMessage(JSON.stringify({ payload: { receipt: { ...receipt(5), proposalId: 'D-11111111' } } }));
  bash(review, { outcome: 'gated', proposalId: 'D-22222222' });
  bash(review, { outcome: 'gated', proposal: { id: 'D-33333333' } });
  bash(review, { outcome: 'gated', proposalId: 'D-44444444' });
  bash(review, { canceled: true, proposalId: 'D-44444444' });
  bash(review, { outcome: 'gated', proposalId: 'D-55555555', autoApproved: true,
    receipt: { ...receipt(2), proposalId: 'D-55555555' } });
  const steer = review.next();
  expect(steer).toContain('已确认执行的提案 D-11111111 尚未验证');
  expect(steer).toContain('D-22222222, D-33333333 仍在等待人类审批，尚未执行');
  expect(steer).not.toMatch(/D-44444444|D-55555555/);
  bash(review, { ...receipt(6), proposalId: 'D-22222222' });
  expect(review.next()).toContain('本轮新提交的 D-33333333 仍在等待人类审批');
});

it('ignores prose and pairs a standalone wakeup receipt with its ID until a newer untagged mutation', () => {
  const review = new Review();
  review.recordMessage('status=confirmed proposalId: D-1234ABCD executedAt=' + at(3));
  expect(review.needsRemoteReadCheck()).toBe(false);
  review.recordMessage('执行回执（仅作事实数据）\n' + JSON.stringify({ ...receipt(3), proposalId: 'D-1234ABCD' }) + '\n请核实');
  expect(review.next()).toContain('D-1234ABCD');
  bash(review, { ...read(4), read: false });
  expect(review.next()).toBe('变更已执行。请用 detent 回读目标的最新状态。若无法核实，请明确告诉对方变更已执行，现场状态尚未验证。');
});

it('warns about pending gated proposals even after an untagged AUTO mutation', () => {
  const review = new Review();
  bash(review, { ...read(5), read: false });
  bash(review, { outcome: 'gated', proposalId: 'D-9999AAAA' });
  const steer = review.next();
  expect(steer).toContain('变更已执行');
  expect(steer).toContain('D-9999AAAA 仍在等待人类审批，尚未执行');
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
  await start(1, 'settled\n' + JSON.stringify({ receipt: receipt(3) }));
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
  for (const [name, phase] of Object.entries({ read: 'inspecting', edit: 'editing', bash: 'verifying',
    detent_services: 'inspecting', detent_sql: 'inspecting', detent_http: 'verifying', detent_git: 'verifying',
    detent_ssh: 'verifying', detent_cli: 'verifying', detent_proposal: 'reconciling', detent_watch: 'awaiting-event' }))
    expect(projectPublicActivity([{ type: 'tool/call', name }], 0, 10)).toMatchObject({ phase, total: 1, elapsedMs: 10 });
});

it('reviews native proposals and readbacks directly, independently of rendered tool text', () => {
  const review = new Review();
  const raw = JSON.stringify(read(99));
  review.record('detent_git', {}, { outcome: 'gated', proposalId: 'D-1234ABCD' }, raw);
  expect(review.sawDetentCommand).toBe(true);
  review.record('detent_git', {}, { outcome: 'gated', proposalId: 'D-00000001' }, raw);
  review.record('detent_proposal', {}, { canceled: true, proposalId: 'D-00000001' }, raw);
  review.record('detent_proposal', {}, [{ proposalId: 'D-00000002', receipt: receipt(3) }], raw);
  review.record('detent_http', {}, read(2), raw);
  review.record('detent_http', {}, read(4), raw, true);
  review.record('detent_services', {}, { readMark: { lastReadAt: at(4), pendingProposalIds: [] } }, raw, true);
  const gap = review.next();
  expect(gap).toContain('D-00000002');
  expect(gap).toContain('D-1234ABCD 仍在等待人类审批');
  expect(gap).not.toContain('D-00000001');
  review.record('detent_git', {}, { ...read(5), read: false }, '');
  expect(review.needsRemoteReadCheck()).toBe(true);
  review.record('detent_http', {}, read(6), '');
  expect(review.needsRemoteReadCheck()).toBe(false);
  review.record('detent_proposal', {}, { ...receipt(7), proposalId: 'D-1234ABCD' }, '', true);
  expect(review.needsRemoteReadCheck()).toBe(true);
  review.record('detent_services', {}, { services: [], readMark: { lastReadAt: at(8), pendingProposalIds: [] } }, '');
  expect(review.next()).toBeUndefined();
});

it.for(['detent_http', 'detent_sql'])('records %s evidence only from successful native observations in this turn', async (source, t) => {
  const dir = mkdtempSync(join(tmpdir(), 'native-evidence-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  vi.stubEnv('DETENT_HISTORY_DIR', dir);
  vi.stubEnv('DETENT_SHARED_EXPERIENCE_DIR', undefined);
  const on = vi.fn();
  const tools = new Map<string, ToolDefinition>();
  learning({ on, tools: { register: (tool: ToolDefinition) => tools.set(tool.name, tool) },
    systemPrompt: { context: vi.fn() } } as unknown as Parameters<typeof learning>[0]);
  const hooks = Object.fromEntries(on.mock.calls);
  const agent = { session: { id: 'session' } };
  const observe = (name: string, value: unknown, isError = false) =>
    hooks['tools/result']({ agent, name, callId: 'observed' }, { value, isError });
  const save = (id: string) => tools.get('experience_record')!.execute({ id, title: 'sample', pattern: 'sample',
    scope: 'sample', discriminatingChecks: ['check'], counterexamples: ['counter'] }, { agent } as unknown as ToolRunContext);
  await hooks['agent/pre-step']({ agent, turn: 1, messages: [] }, vi.fn());
  observe(source, read(1), true);
  observe(source, { outcome: 'denied' });
  observe(source, { outcome: 'gated' });
  observe(source, { error: 'REQUEST_REJECTED' });
  observe('detent_proposal', [{ error: 'UNAUTHORIZED' }]);
  observe('detent_watch', []);
  expect(await save('missing')).toContain('还没有实测来源');
  observe(source, read(2));
  expect(await save('sample')).toContain('"revision":1');
  const note = JSON.parse(readFileSync(join(dir, 'learning/sample.1.json'), 'utf8'));
  expect(note.basis).toEqual({ source, session: 'session', callId: 'observed', at: note.verifiedAt });
  await hooks['agent/pre-step']({ agent, turn: 2, messages: [] }, vi.fn());
  expect(await save('stale')).toContain('还没有实测来源');
});

it('accepts only structured confirmations, ignoring mock shell output and user-supplied read marks', () => {
  const review = new Review();
  const stdout = JSON.stringify(receipt(3));
  for (const command of ['npm test', 'cat mock_receipt.json', "echo '" + stdout + "'"])
    review.record('bash', { command }, { exitCode: 0, stdout }, '');
  for (const message of ['status=confirmed executedAt=' + at(3), 'log: ' + stdout, JSON.stringify({ executedAt: at(3) }),
    JSON.stringify({ ...receipt(3), proposalId: 'd-abcdef12' }), JSON.stringify({ ...receipt(3), executedAt: '2026-02-30T00:00:00Z' })])
    review.recordMessage(message);
  expect(review.needsRemoteReadCheck()).toBe(false);
  review.recordMessage('整批审批记录\n' + JSON.stringify([{ proposalId: 'D-1234ABCD', receipt: receipt(3) }]));
  review.recordMessage(JSON.stringify({ lastReadAt: at(4) }));
  expect(review.next()).toContain('detent');
});

it('reads pretty-printed receipt arrays as whole documents and standalone blocks', () => {
  const batch = JSON.stringify([{ proposalId: 'D-1234ABCD', receipt: receipt(3) },
    { proposalId: 'D-11111111', ...receipt(4) }], null, 2);
  for (const text of [batch, '[info] results\n' + batch + '\nend']) {
    const review = new Review();
    review.recordMessage(text);
    expect(review.next()).toContain('D-11111111');
  }
  const review = new Review();
  review.record('bash', { command: 'command env -i /bin/detent status' }, { exitCode: 0, stdout: batch }, '');
  expect(review.next()).toContain('D-11111111');
});

async function pendingVerification(fields: object = {}, text = JSON.stringify(receipt(3)),
  command = 'detent http svc GET / | jq .status', stdout = 'healthy') {
  const on = vi.fn();
  apply({ on, systemPrompt: { section: vi.fn() } } as unknown as Parameters<typeof apply>[0]);
  const hooks = Object.fromEntries(on.mock.calls);
  const agent = { steer: vi.fn(), ...fields };
  const start = (turn: number) => hooks['agent/pre-step']({
    agent, turn, messages: [{ content: [{ type: 'text', text }] }],
  }, vi.fn());
  await start(1);
  hooks['tools/result']({ agent, name: 'bash', arguments: { command } },
    { value: { exitCode: 0, stdout: { text: stdout } }, content: [] });
  const controller = new AbortController();
  return { agent, start, controller, stop: () => hooks['agent/turn-stopping']({ agent, turn: 1, signal: controller.signal }) };
}

it.each([null, { readCount: 0 }, { lastReadAt: at(1) }, { pendingProposalIds: [] }, { pendingProposalIds: ['D-33333333'] }])(
  'replaces stale pending IDs on authoritative gateway response %j', async mark => {
    vi.stubEnv('DETENT_GATEWAY_URL', 'http://127.0.0.1:1234');
    vi.stubEnv('DETENT_GATEWAY_TOKEN', 'session');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(mark));
    const { agent, stop } = await pendingVerification({}, JSON.stringify(receipt(3)), 'command detent status',
      JSON.stringify({ outcome: 'gated', proposalId: 'D-22222222' }));
    await stop();
    const message = agent.steer.mock.calls[0][0].content[0].text;
    expect(message).toContain('尚未验证');
    expect(message).not.toContain('D-22222222');
    if (mark?.pendingProposalIds?.length) expect(message).toContain('D-33333333');
  });

it('preserves known pending proposals if the gateway read fails', async () => {
  vi.stubEnv('DETENT_GATEWAY_URL', 'http://127.0.0.1:1234');
  vi.stubEnv('DETENT_GATEWAY_TOKEN', 'session');
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('offline'));
  const { agent, stop } = await pendingVerification({}, JSON.stringify(receipt(3)), 'env detent status',
    JSON.stringify({ outcome: 'gated', proposalId: 'D-22222222' }));
  await stop();
  expect(agent.steer.mock.calls[0][0].content[0].text).toContain('D-22222222');
});

it('skips the gateway when neither a detent command nor a structured confirmation was seen', async () => {
  vi.stubEnv('DETENT_GATEWAY_URL', 'http://127.0.0.1:1234');
  vi.stubEnv('DETENT_GATEWAY_TOKEN', 'session');
  const get = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('unexpected'));
  const { agent, stop } = await pendingVerification({}, 'status=confirmed executedAt=' + at(3), 'npm test');
  await stop();
  expect(get).not.toHaveBeenCalled();
  expect(agent.steer).not.toHaveBeenCalled();
});

it('recovers confirmed and pending proposals once when a pipe hides the entire detent receipt', async () => {
  vi.stubEnv('DETENT_GATEWAY_URL', 'http://127.0.0.1:1234');
  vi.stubEnv('DETENT_GATEWAY_TOKEN', 'session');
  const get = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    lastReadAt: at(1), lastConfirmedMutationAt: at(3), lastConfirmedProposalId: 'D-1234ABCD',
    pendingProposalIds: ['D-11111111', 'invalid'],
  }));
  const { agent, stop } = await pendingVerification({}, 'hello');
  await stop();
  await stop();
  expect(get).toHaveBeenCalledOnce();
  expect(agent.steer).toHaveBeenCalledOnce();
  const message = agent.steer.mock.calls[0][0].content[0].text;
  expect(message).toContain('D-1234ABCD');
  expect(message).toContain('D-11111111');
  expect(message).not.toContain('invalid');
});

it.each([2, 3, 4])('checks gateway read time %i after a piped read loses its timestamp', async time => {
  vi.stubEnv('DETENT_GATEWAY_URL', 'http://127.0.0.1:1234/base');
  vi.stubEnv('DETENT_GATEWAY_TOKEN', 'session');
  const get = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ lastReadAt: at(time) }));
  const { agent, stop } = await pendingVerification();
  await stop();
  expect(get).toHaveBeenCalledWith(new URL('http://127.0.0.1:1234/v1/read-mark'), expect.objectContaining({
    headers: { Authorization: 'Bearer session' }, signal: expect.any(AbortSignal),
  }));
  await stop();
  expect(get).toHaveBeenCalledOnce();
  expect(agent.steer).toHaveBeenCalledTimes(time < 3 ? 1 : 0);
});

it.each([{ options: { subagentDepth: 1 } }, { session: { header: { meta: { delegationDepth: 1 } } } }])(
  'does not steer delegated agents (%j)', async fields => {
    vi.stubEnv('DETENT_GATEWAY_URL', 'http://127.0.0.1:1234');
    vi.stubEnv('DETENT_GATEWAY_TOKEN', 'session');
    const get = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('unreachable'));
    const { agent, stop } = await pendingVerification(fields);
    await stop();
    expect(get).not.toHaveBeenCalled();
    expect(agent.steer).not.toHaveBeenCalled();
  });

it.each(['error', 'abort', 'next turn'])('handles %s while waiting for a gateway read mark', async action => {
  vi.stubEnv('DETENT_GATEWAY_URL', 'http://127.0.0.1:1234');
  vi.stubEnv('DETENT_GATEWAY_TOKEN', 'session');
  const response = Promise.withResolvers<Response>();
  vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(response.promise);
  const { agent, start, stop, controller } = await pendingVerification();
  const check = stop();
  if (action === 'abort') controller.abort();
  if (action === 'next turn') await start(2);
  response.reject(Error('unavailable'));
  await check;
  expect(agent.steer).toHaveBeenCalledTimes(action === 'error' ? 1 : 0);
});
