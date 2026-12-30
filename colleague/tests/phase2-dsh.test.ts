import { expect, it, vi } from 'vitest';
import { apply, Review } from '../engineering/completion.ts';
import { projectPublicActivity } from '../../runtime/src/runtime/bridge.ts';

const at = (n: number) => new Date(n * 1000).toISOString();
const mutation = (n: number, id?: string) => ({ lastConfirmedMutationAt: at(n), lastConfirmedProposalId: id });

it('reminds once per new confirmed mutation, at most twice within the turn', () => {
  const review = new Review();
  review.recordReadMark({ ...mutation(4), lastReadAt: at(1) });
  review.recordReadMark({ ...mutation(2), lastReadAt: at(3) });
  expect(review.next()).toContain('detent');
  expect(review.next()).toBeUndefined();
  review.recordReadMark(mutation(5));
  expect(review.next()).toContain('尚未验证');
  review.recordReadMark(mutation(6));
  expect(review.next()).toBeUndefined();
});

it.each([4, 5])('accepts a fresh read at %i even if an older mark arrives later', time => {
  const review = new Review();
  review.recordReadMark(mutation(4));
  expect(review.needsRemoteReadCheck()).toBe(true);
  review.recordReadMark({ lastReadAt: at(time) });
  review.recordReadMark({ lastReadAt: at(2) });
  expect(review.needsRemoteReadCheck()).toBe(false);
  expect(review.next()).toBeUndefined();
});

it('ignores rendered text, nested tool results, invalid IDs, invalid timestamps and failed writes', () => {
  const review = new Review();
  for (const value of [JSON.stringify(mutation(3)), [mutation(3)], { data: mutation(3) },
    { outcome: 'executed', read: false, status: 400, observedAt: at(3) }, { status: 'failed', executedAt: at(3) },
    { receipt: { status: 'confirmed', executedAt: at(3) } }, mutation(2, ''), mutation(2, 'has space'),
    mutation(2, ' padded '), mutation(2, 'id\nline'),
    { lastConfirmedMutationAt: '2026-02-30T00:00:00Z' }]) review.recordReadMark(value);
  expect(review.next()).toBeUndefined();
  review.recordReadMark({ ...mutation(5), pendingProposalIds: ['opaque-pending-1', 'bad id', ''] });
  review.recordReadMark(undefined);
  const gap = review.next();
  expect(gap).toContain('变更已执行');
  expect(gap).toContain('opaque-pending-1 仍在等待人类审批，尚未执行');
  expect(gap).not.toContain('bad id');
});

it('reminds for arbitrary opaque proposal IDs', () => {
  const review = new Review();
  review.recordReadMark({ ...mutation(5, 'prop_opaque-42'), pendingProposalIds: ['d-1234abcd', 'D-abc12345'] });
  const gap = review.next();
  expect(gap).toContain('已确认执行的提案 prop_opaque-42 尚未验证');
  expect(gap).toContain('d-1234abcd, D-abc12345 仍在等待人类审批，尚未执行');
});

it('keeps the newest confirmation and replaces canceled or settled pending IDs', () => {
  const review = new Review();
  review.recordReadMark({ ...mutation(5, 'D-11111111'), pendingProposalIds: ['D-44444444', 'D-55555555'] });
  review.recordReadMark({ ...mutation(2, 'D-55555555'), pendingProposalIds: ['D-22222222', 'D-33333333'] });
  const steer = review.next();
  expect(steer).toContain('已确认执行的提案 D-11111111 尚未验证');
  expect(steer).toContain('D-22222222, D-33333333 仍在等待人类审批，尚未执行');
  expect(steer).not.toMatch(/D-44444444|D-55555555/);
  review.recordReadMark({ ...mutation(6, 'D-22222222'), pendingProposalIds: ['D-33333333'] });
  expect(review.next()).toContain('D-33333333 仍在等待人类审批');
});

it('projects only native tool phases', () => {
  for (const [name, phase] of Object.entries({ read: 'inspecting', edit: 'editing', bash: 'verifying',
    detent_services: 'inspecting', detent_sql: 'inspecting', detent_http: 'verifying', detent_git: 'verifying',
    detent_ssh: 'verifying', detent_cli: 'verifying', detent_proposal: 'reconciling', detent_watch: 'awaiting-event' }))
    expect(projectPublicActivity([{ type: 'tool/call', name }], 0, 10)).toMatchObject({ phase, total: 1, elapsedMs: 10 });
});

it.each([null, { readCount: 0 }, { lastReadAt: at(1) }, { pendingProposalIds: [] }, { pendingProposalIds: ['D-33333333'] }])(
  'replaces stale pending IDs on authoritative gateway response %j', mark => {
    const review = new Review();
    review.recordReadMark({ ...mutation(3), pendingProposalIds: ['D-22222222'] });
    review.recordReadMark(mark);
    const gap = review.next();
    expect(gap).toContain('尚未验证');
    expect(gap).not.toContain('D-22222222');
    if (mark?.pendingProposalIds?.length) expect(gap).toContain('D-33333333');
  });

function pendingVerification(fields: object = {}) {
  vi.stubEnv('DETENT_GATEWAY_URL', 'http://127.0.0.1:1234/base');
  vi.stubEnv('DETENT_GATEWAY_TOKEN', 'session');
  const on = vi.fn();
  apply({ on } as unknown as Parameters<typeof apply>[0]);
  const hooks = Object.fromEntries(on.mock.calls);
  const agent = { steer: vi.fn(), ...fields };
  const controller = new AbortController();
  return { agent, controller, stop: (turn = 1) => hooks['agent/turn-stopping']({ agent, turn, signal: controller.signal }) };
}

it.each([2, 3, 4])('checks read time %i against the gateway even with no visible tool response', async time => {
  const get = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    ...mutation(3, 'D-11223344'), lastReadAt: at(time), pendingProposalIds: ['D-11111111', 'has space'],
  }));
  const { agent, stop } = pendingVerification();
  await stop();
  await stop();
  expect(get).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenCalledWith(new URL('http://127.0.0.1:1234/v1/read-mark'), expect.objectContaining({
    headers: { Authorization: 'Bearer session' }, signal: expect.any(AbortSignal), redirect: 'error',
  }));
  expect(agent.steer).toHaveBeenCalledTimes(time < 3 ? 1 : 0);
  if (time < 3) {
    const gap = agent.steer.mock.calls[0][0].content[0].text;
    expect(gap).toContain('D-11223344');
    expect(gap).toContain('D-11111111');
    expect(gap).not.toContain('has space');
  }
});

it.each([{ options: { subagentDepth: 1 } }, { session: { header: { delegationDepth: 1 } } }, { session: { header: { origin: 'subagent' } } }])(
  'does not steer delegated agents (%j)', async fields => {
    const get = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('unreachable'));
    const { agent, stop } = pendingVerification(fields);
    await stop();
    expect(get).not.toHaveBeenCalled();
    expect(agent.steer).not.toHaveBeenCalled();
  });

it.each(['error', 'abort', 'next turn', 'http failure'])('discards stale or unavailable marks on %s', async action => {
  const response = Promise.withResolvers<Response>();
  vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(response.promise).mockResolvedValue(Response.json(null));
  const { agent, stop, controller } = pendingVerification();
  const check = stop();
  if (action === 'abort') controller.abort();
  if (action === 'next turn') await stop(2);
  if (action === 'error') response.reject(Error('unavailable'));
  else response.resolve(Response.json(mutation(3), { status: action === 'http failure' ? 503 : 200 }));
  await check;
  expect(agent.steer).not.toHaveBeenCalled();
});
