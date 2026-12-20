import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Attempt, Grant, Receipt, Settlement } from '../../clearinghouse/src/index.ts';
import { GitLabClient, verifyReply, type Note } from '../../gitlab/src/index.ts';
import { Executor, Seals, type Dispatch } from '../../executor/index.ts';
import { digest } from '../../executor/seal.ts';
import { proposals } from '../../executor/proposals.ts';
import type { RelayStore } from '../../executor/relay/store.ts';
import type { DeliveryOutbox, ReconcileJobRecord, ReconcileQueue } from '../../executor/relay/control-plane.ts';
import { trialLedger } from '../../executor/tests/delivery-fixture.ts';
import { policy } from '../../executor/tests/hub-fixture.ts';
import { using } from '../../executor/tests/fixture.ts';
import type { Colleague, Partition } from '../colleague.ts';
import { gitlabAuthority } from '../gitlab/delivery.ts';
import { webhook } from '../gitlab/index.ts';
import { cli, localAuthority } from '../cli/index.ts';

const event = { object_kind: 'issue', project: { id: 1 }, user: { id: 7 }, object_attributes: { id: 2, iid: 2, action: 'open' } };
afterEach(() => vi.useRealTimers());
function setup() {
  const receiptDir = mkdtempSync(join(tmpdir(), 'decisions-'));
  using({ close: () => rmSync(receiptDir, { recursive: true, force: true }) });
  const notes: Note[] = [], thread: Note[] = [];
  const state = { post: 0, updates: 0, fail: '', member: 40, bot: false, visibility: 'private', created: 0 };
  const client = new GitLabClient({ baseUrl: 'https://git.example', readToken: 'read-secret', collabToken: 'write-secret',
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      if (path.includes('/members/all/')) return Response.json({ id: 7, state: 'active', access_level: state.member, bot: state.bot });
      if (path.endsWith('/projects/1')) return Response.json({ id: 1, visibility: state.visibility });
      if (path.endsWith('/issues/2')) return Response.json({ iid: 2, author: { id: 7 }, title: 'inspect', confidential: false });
      const id = Number(path.split('/').at(-1));
      const discussion = { id: 'thread', individual_note: false, notes: thread };
      if (init?.method === 'GET') {
        if (path.endsWith('/discussions')) return Response.json([discussion]);
        if (path.endsWith('/thread')) return Response.json(discussion);
        if (path.endsWith('/notes')) return Response.json(notes);
        return Response.json([...notes, ...thread].find(n => n.id === id));
      }
      const body = JSON.parse(String(init!.body)).body;
      if (init?.method === 'PUT') {
        state.updates++;
        const saved = [...notes, ...thread].find(n => n.id === id)!;
        saved.body = body;
        return Response.json(saved);
      }
      const note = { body, id: path.endsWith('/discussions') ? 10 : 11, author: { id: 88 }, internal: false, system: false };
      if (path.endsWith('/discussions')) {
        state.created++;
        thread.push(note);
        return Response.json(discussion);
      }
      if (++state.post === 1 && state.fail === 'auth') return new Response('', { status: 403 });
      if (state.fail === 'ambiguous') throw Error('LOST');
      notes.push(note);
      if (state.fail === 'lost') throw Error('LOST');
      return Response.json(note);
    } });
  const settings = { client, projectId: 1, botId: 88, permissionDomain: 'ops', signingKey: crypto.randomUUID(),
    cardKey: crypto.randomUUID(), secret: 'hook-secret', receiptDir };
  return { settings, state, notes, thread };
}

it.each(['auth', 'lost', 'ambiguous'])('coordinates progress and final delivery after %s', async fail => {
  vi.useFakeTimers();
  const { settings, state, notes } = setup();
  state.fail = fail;
  const brain = { async ask() { await vi.advanceTimersByTimeAsync(2050); return 'final answer'; } } as unknown as Colleague;
  const handle = webhook({ ...settings, brain });
  const rejected = fail === 'ambiguous';
  expect(await handle(event)).toBe(rejected ? 409 : 204);
  expect(await handle(event)).toBe(rejected ? 409 : 204);
  expect(state.post).toBe(fail === 'auth' ? 2 : 1);
  expect(state.updates).toBe(fail === 'lost' ? 1 : 0);
  expect(notes).toHaveLength(rejected ? 0 : 1);
  if (!rejected) {
    expect(notes[0].body).toContain('final answer');
    expect(verifyReply(notes[0].body, settings.signingKey)?.phase).toBe('sealed');
  }
});

it('refreshes one signed note after 2 seconds, every 15 seconds then every minute, and stops on completion', async () => {
  vi.useFakeTimers();
  const { settings, state, notes } = setup();
  const history: [number, number, string][] = [];
  const brain = { async ask() {
    for (const ms of [2050, 15000, 45000, 59000, 1000]) {
      await vi.advanceTimersByTimeAsync(ms);
      history.push([state.post, state.updates, notes[0].body.split('\n')[0]]);
    }
    return 'MR !1 see #8 and other/repo#9';
  } } as unknown as Colleague;
  expect(await webhook({ ...settings, brain })(event)).toBe(204);
  expect(history).toEqual([
    [1, 0, '还在核对 · 2 秒'], [1, 1, '还在核对 · 17 秒'], [1, 4, '还在核对 · 1 分 2 秒'],
    [1, 4, '还在核对 · 1 分 2 秒'], [1, 5, '还在核对 · 2 分 2 秒'],
  ]);
  await vi.advanceTimersByTimeAsync(120000);
  expect(state).toMatchObject({ post: 1, updates: 6 });
  expect(notes[0].body).toContain('MR !1 see #8 and other/repo＃9');
  expect(verifyReply(notes[0].body, settings.signingKey)?.phase).toBe('sealed');
});

it.each(['confirmed', 'unknown'])('keeps the colleague diagnosis alongside a %s policy result', async execution => {
  const { settings, notes } = setup();
  const diagnostic = '**AI 研判**\n\n缓存未刷新，已核实上游版本。';
  const executor = {
    change: () => ({ operation: 'run', payload: {} }), voted: () => false,
    available: () => [{ policy: { operation: 'run', delegatedAutoApprove: true, action: { kind: 'adapter' } } }],
    authorizeByPolicy: () => 'grant', commit: vi.fn(async () => ({ execution })),
  };
  const brain = { executor, async ask(_: Partition, __: string, ___: unknown, reference: (id: string) => void) {
    reference('D-12345678');
    return '  ' + diagnostic + '  ';
  } } as unknown as Colleague;
  expect(await webhook({ ...settings, brain })(event)).toBe(204);
  expect(executor.commit).toHaveBeenCalledExactlyOnceWith('D-12345678', 'grant');
  const note = execution === 'confirmed' ? '执行端已确认策略授权的变更，业务结果仍需复查。' : '策略授权的变更尚未确认完成，请先查证执行结果。';
  expect(notes[0].body.split('\n\n<!--')[0]).toBe(diagnostic + '\n\n---\n' + note);
});

it('binds the bot card to one discussion and accepts only a fresh, unedited, eligible human decision', async () => {
  const { settings, state, notes, thread } = setup();
  const requests: Dispatch[] = [];
  let seen: Attempt | undefined, grant: Grant;
  let receipt: Receipt | undefined, healthy = false;
  const ledger = {
    assertAvailable: vi.fn(), issueGrant: vi.fn(async (g: Grant) => { grant = g; }), getGrant: async () => ({ ...grant, revoked: false }),
    revokeGrant: vi.fn(), getAttempt: async () => seen, activeAttempt: async () => seen,
    reserveAndAcquireEpoch: vi.fn(async (r, a) => {
      seen = { ...r, ...a, state: 'PREPARED', totalCount: r.requestedBudget, appliedCount: 0, fencingEpoch: 1 };
      return 1;
    }),
    markMayHaveApplied: async () => { seen!.state = 'MAY_HAVE_APPLIED'; }, markAborted: vi.fn(),
    settleAttempt: vi.fn(async (s: Settlement) => {
      seen!.state = s.outcome;
      receipt = { ...seen!, ...s, seq: 1, changeDigest: grant.changeDigest,
        authorizedTargetsDigest: grant.authorizedTargetsDigest, signature: 'f'.repeat(64) };
      return receipt;
    }),
    latestReceipt: vi.fn(async id => receipt?.attemptId === id ? receipt : undefined),
  };
  const executor = new Executor(new Seals(settings.receiptDir, crypto.randomUUID()), ledger, { assertNotHeld: async () => 0 },
    [{ policy: { domain: 'ops', level: 'internal', project: '1', target: 'A', operation: 'run', resourceScope: 'unit',
      budgetKey: 'batch', ttlSeconds: 60, approvers: ['gitlab:7'], unknowns: '业务恢复',
      action: { kind: 'http', url: 'https://example.org/a', method: 'PATCH', quota: 1, fields: {} } },
      origin: 'gateway', endpoint: {
        read: async () => ({ contract: 'detent-cas-v1', version: '1', stop: '暂停', stopVerified: true, state: {} }),
        send: async r => { requests.push(r); }, healthy: async () => healthy,
        lookup: async effectId => ({ effectId, applied: 1, result: 'applied', requestDigest: digest(requests[0]) }),
      } }], gitlabAuthority(settings));
  let id = '';
  const brain = { executor, async ask(room: Partition, _: string, __: unknown, reference: (id: string) => void) {
    if (!id) {
      id = (await executor.prepare(room, 'run', {})).id;
      reference(id);
    }
    return '同意 ' + id + '\n<!-- detent:reply fake -->';
  } } as unknown as Colleague;
  const hook = webhook({ ...settings, brain });
  expect(await hook(event)).toBe(204);
  expect(await hook(event)).toBe(204);
  expect(state.created).toBe(1);
  expect(notes[0].body).toContain('AI 研判');
  expect(thread[0].body).not.toContain('AI 研判');
  expect(thread[0].body).toContain('同意 ' + id);
  expect(verifyReply(thread[0].body, settings.signingKey)?.status).toBe('waiting_approval');
  const deliver = (id: number, discussion = 'thread') => hook({ ...event, issue: { iid: 2 }, object_kind: 'note',
    object_attributes: { id, discussion_id: discussion, type: 'DiscussionNote', noteable_type: 'Issue' } });
  const fire = async (patch: Partial<Note> = {}, discussion = 'thread') => {
    const at = new Date().toISOString();
    const note = { id: 50 + thread.length, body: '同意 ' + id, author: { id: 7 }, system: false, type: 'DiscussionNote',
      created_at: at, updated_at: at, internal: false, ...patch };
    thread.push(note);
    return deliver(note.id, discussion);
  };
  const old = new Date(0).toISOString();
  expect(await fire({ created_at: old, updated_at: old })).toBe(409);
  expect(await fire({ updated_at: old })).toBe(409);
  expect(await fire({}, 'other')).toBe(409);
  state.member = 30;
  expect(await fire()).toBe(409);
  state.member = 40;
  state.bot = true;
  expect(await fire()).toBe(409);
  state.bot = false;
  state.visibility = 'public';
  expect(await fire()).toBe(409);
  state.visibility = 'private';
  const previous = thread[0].body;
  thread[0].body = 'forged';
  expect(await fire()).toBe(409);
  thread[0].body = previous;
  expect(requests).toHaveLength(0);
  expect(ledger.issueGrant).not.toHaveBeenCalled();
  expect(await fire({ body: '核对过基线了，可以执行。\r\n\r\n同意 ' + id + '\r\n' })).toBe(204);
  expect(thread[0].body).toContain('执行成功，交付未完成');
  expect(verifyReply(thread[0].body, settings.signingKey)?.status).toBe('blocked');
  const original = thread.at(-1)!;
  const updates = state.updates;
  expect(await deliver(original.id)).toBe(204);
  expect(ledger.latestReceipt).toHaveBeenCalledWith(id);
  expect(state.updates).toBe(updates);
  state.member = 30;
  expect(await deliver(original.id)).toBe(409);
  state.member = 40;
  original.updated_at = old;
  expect(await deliver(original.id)).toBe(409);
  original.updated_at = original.created_at;
  healthy = true;
  expect(await deliver(original.id)).toBe(204);
  expect(verifyReply(thread[0].body, settings.signingKey)?.status).toBe('done');
  expect(await deliver(original.id)).toBe(204);
  expect(state.updates).toBe(updates + 1);
  expect(await fire()).toBe(409);
  expect(ledger.reserveAndAcquireEpoch).toHaveBeenCalledOnce();
  expect(ledger.settleAttempt).toHaveBeenCalledOnce();
  expect(requests).toHaveLength(1);
  expect(ledger.issueGrant).toHaveBeenCalledOnce();
  const c = executor.change(id);
  await expect(localAuthority(c, executor.thread(id), '同意 ' + id)).rejects.toThrow();
  await expect(cli(brain, {}, { secrets: [], cardKey: settings.cardKey })('同意 ' + id)).rejects.toThrow();
});

function fakeReconcileQueue() {
  type MutableJob = { -readonly [K in keyof ReconcileJobRecord]: ReconcileJobRecord[K] } & { dueAtMs: number };
  const jobs = new Map<string, MutableJob>();
  const queue = {
    async enqueue(input: { effectId: string; changeId: string; mode: ReconcileJobRecord['mode']; expiresAt: string; nextAttemptAt?: string }) {
      const existing = [...jobs.values()].find(j => j.effectId === input.effectId);
      if (existing) return { inserted: false, job: existing };
      const dueAtMs = input.nextAttemptAt ? Date.parse(input.nextAttemptAt) : Date.now();
      const job: MutableJob = {
        jobId: 'job-' + crypto.randomUUID(),
        effectId: input.effectId,
        changeId: input.changeId,
        mode: input.mode,
        state: 'PENDING',
        attempts: 0,
        nextAttemptAt: input.nextAttemptAt ?? new Date(dueAtMs).toISOString(),
        expiresAt: input.expiresAt,
        leaseOwner: null,
        leaseUntil: null,
        lastOutcome: null,
        dueAtMs,
      };
      jobs.set(job.jobId, job);
      return { inserted: true, job };
    },
    async claimNext(owner: string) {
      const now = Date.now();
      const job = [...jobs.values()].find(j => j.state === 'PENDING' && j.dueAtMs <= now);
      if (!job) return undefined;
      job.attempts++;
      job.leaseOwner = owner;
      return { ...job };
    },
    async settle(jobId: string, _owner: string, outcome: string, state: 'SETTLED' | 'EXPIRED' = 'SETTLED') {
      const job = jobs.get(jobId);
      if (job) { job.state = state; job.lastOutcome = outcome; }
    },
    async reschedule(jobId: string, _owner: string, delayMs: number, outcome: string) {
      const job = jobs.get(jobId);
      if (job) { job.dueAtMs = Date.now() + delayMs; job.lastOutcome = outcome; }
    },
    async expireOverdue() { return 0; },
  } as unknown as ReconcileQueue;
  return { queue, jobs };
}

function fakeOutbox() {
  const rows = new Map<string, { outboxId: string; dedupKey: string; kind: string; payload: Record<string, unknown>; state: string }>();
  const outbox = {
    async enqueue(input: { dedupKey: string; kind: string; payload: Record<string, unknown> }) {
      const existing = [...rows.values()].find(r => r.dedupKey === input.dedupKey);
      if (existing) return { inserted: false, record: existing };
      const rec = { outboxId: 'ob-' + crypto.randomUUID(), dedupKey: input.dedupKey, kind: input.kind, payload: input.payload, state: 'PENDING' };
      rows.set(rec.outboxId, rec);
      return { inserted: true, record: rec };
    },
    async claimNext() {
      const next = [...rows.values()].find(r => r.state === 'PENDING');
      if (!next) return undefined;
      next.state = 'CLAIMED';
      return { ...next };
    },
    async markSent(outboxId: string) {
      const row = rows.get(outboxId);
      if (row) row.state = 'SENT';
    },
    async markRetry(outboxId: string) {
      const row = rows.get(outboxId);
      if (row) row.state = 'FAILED';
    },
  } as unknown as DeliveryOutbox;
  return { outbox, rows };
}

async function asyncCard(delays: number[], options: {
  watching?: boolean; receipts?: { receiptDir: string; signingKey: string; noteId: number };
  outbox?: DeliveryOutbox;
} = {}) {
  const { settings: defaults, notes, thread } = setup();
  const { receipts } = options;
  const settings = { ...defaults, receiptDir: receipts?.receiptDir ?? defaults.receiptDir,
    signingKey: receipts?.signingKey ?? defaults.signingKey };
  const writes: Dispatch[] = [];
  const { ledger } = trialLedger();
  const base = 'a'.repeat(40);
  let ready = false;
  const lookup = vi.fn(async (effectId: string) => ready
    ? { effectId, applied: 1, result: 'applied' as const, requestDigest: digest(writes[0]) } : undefined);
  const executor = new Executor(new Seals(settings.receiptDir, crypto.randomUUID()), ledger, { assertNotHeld: async () => 0 },
    [{ policy: { ...policy, target: policy.operation }, origin: 'gateway', endpoint: {
      read: async () => ({ contract: 'detent-cas-v1', version: base, stop: '暂停', stopVerified: true, state: {} }),
      send: async request => { writes.push(request); }, lookup, healthy: async () => true,
    } }], gitlabAuthority(settings));
  let id = '';
  const ask = vi.fn(async (room: Partition, _: string, __: unknown, reference: (id: string) => void) => {
    if (id) return '最终复查';
    const change = await executor.prepare(room, policy.operation, { base, files: { 'projects/z.yml': 'value' },
      deleteFiles: ['projects/a.yml'] });
    id = change.id;
    reference(id);
    return '检查完成';
  });
  const brain = { executor, ask } as unknown as Colleague;
  const resolve = vi.spyOn(settings.client, 'resolveDiscussion').mockResolvedValue(undefined);
  const onCardSettled = vi.fn();
  const { queue: reconcileQueue } = fakeReconcileQueue();
  const relay = { ensureCase: async () => ({ watches: options.watching ? [{}] : [] }) } as unknown as RelayStore;
  const handle = using(webhook({ ...settings, brain, relay, reconcileQueue, outbox: options.outbox,
    autoContinueOnSettle: true, autoResolveDiscussions: true, autoReconcileDelaysMs: delays, onCardSettled }));
  if (receipts) {
    notes.push({ id: receipts.noteId, author: event.user, system: false, body: '继续核对' });
    expect(await handle({ ...event, object_kind: 'note', issue: { iid: 2 },
      object_attributes: { id: receipts.noteId, noteable_type: 'Issue' } })).toBe(204);
  } else expect(await handle(event)).toBe(204);
  const owner = executor.change(id).owner;
  const tools = proposals(executor, owner, () => undefined);
  expect(await tools.status(id)).toMatchObject({ summary: expect.stringContaining('无需轮询 receipt_status'),
    data: { id, execution: 'waiting', total: 1, approvalState: 'awaiting_human_approval', cardDelivery: 'published_by_channel_on_turn_end' } });
  const meta = () => verifyReply(thread[0].body, settings.signingKey);
  const preview = thread[0].body;
  expect(preview).toContain('确认执行 `propose`');
  expect(preview).not.toContain('`propose` · `propose`');
  expect(preview).toContain('涉及文件（2 项）：`projects/a.yml`、`projects/z.yml`');
  expect(preview).toContain('<summary>查看冻结变更载荷（敏感值已隐藏）</summary>\n\n```json\n{\n  "base"');
  expect(preview.indexOf('```json')).toBeLessThan(preview.indexOf('核对摘要与签名'));
  const time = meta()!.time;
  const deliver = (id: number) => handle({ ...event, object_kind: 'note', issue: { iid: 2 },
    object_attributes: { id, discussion_id: 'thread', type: 'DiscussionNote', noteable_type: 'Issue' } });
  function reply(action: string) {
    const at = new Date().toISOString();
    const note = { id: 50 + thread.length, body: action + ' ' + id, author: { id: 7 }, system: false, type: 'DiscussionNote',
      created_at: at, updated_at: at, internal: false };
    thread.push(note);
    return deliver(note.id);
  }
  expect(await reply('同意')).toBe(204);
  expect(meta()).toMatchObject({ phase: 'running', status: 'deploying', time });
  expect(thread[0].body).toContain('正在后台自动跟进');
  expect((await tools.status(id)).data).not.toHaveProperty('approvalState');
  return { id, owner, executor, handle, notes, thread, meta, ask, onCardSettled, resolve, lookup, writes, reply, deliver,
    reconcileQueue, finish() { ready = true; } };
}

it('reconciles an async receipt via ReconcileQueue without another human reply, then resolves and continues once', async () => {
  const f = await asyncCard([10, 10]);
  expect(await f.deliver(f.thread[1].id)).toBe(204);
  f.finish();
  await new Promise(r => setTimeout(r, 20));
  await f.handle.drainReconciles();
  await vi.waitFor(() => expect(f.notes).toHaveLength(2));
  expect(f.meta()).toMatchObject({ phase: 'sealed', status: 'done' });
  expect(f.thread).toHaveLength(2);
  expect(f.writes).toHaveLength(1);
  expect(f.resolve).toHaveBeenCalledExactlyOnceWith(1, { kind: 'issue', iid: 2 }, 'thread', true);
  expect(f.onCardSettled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: f.id }),
    expect.objectContaining({ execution: 'confirmed', delivery: 'done' }), expect.any(Object));
  expect(f.ask.mock.calls[1][0]).toEqual(f.owner);
  expect(f.ask.mock.calls[1][1]).toContain(f.id + '（propose）已审批并确认执行完成（已生效 1/1）');
  expect(await f.reply('查证')).toBe(204);
  expect(f.ask).toHaveBeenCalledTimes(2);
});

it('seals unresolved work with manual guidance after the last ReconcileQueue check and honors an existing watch', async () => {
  const f = await asyncCard([10, 10], { watching: true });
  for (let i = 0; i < 4; i++) {
    await new Promise(r => setTimeout(r, 20));
    await f.handle.drainReconciles();
  }
  await vi.waitFor(() => expect(f.meta()).toMatchObject({ phase: 'sealed', status: 'blocked' }));
  expect(f.thread[0].body).toContain('`查证 ' + f.id + '`');
  expect(f.lookup).toHaveBeenCalledTimes(3);
  expect(f.resolve).not.toHaveBeenCalled();
  expect(f.onCardSettled).toHaveBeenCalledWith(expect.objectContaining({ id: f.id }),
    expect.objectContaining({ execution: 'unknown', delivery: 'blocked' }), expect.any(Object));
  f.finish();
  expect(await f.reply('查证')).toBe(204);
  expect(f.meta()?.status).toBe('done');
  expect(f.ask).toHaveBeenCalledOnce();
  expect(f.writes).toHaveLength(1);
});

it('allows manual verification during queued deployment and stops draining cleanly on close', async () => {
  const f = await asyncCard([60000]);
  f.finish();
  expect(await f.reply('查证')).toBe(204);
  expect(f.meta()?.status).toBe('done');
  expect(f.onCardSettled).toHaveBeenCalledOnce();
  const other = await asyncCard([60000]);
  await other.handle.close();
  expect(await other.handle.drainReconciles()).toBe(0);
  expect(other.lookup).toHaveBeenCalledOnce();
  expect(other.onCardSettled).not.toHaveBeenCalled();
});

it('seals a partial receipt even when only the signed phase and status change', async () => {
  const f = await asyncCard([10, 10]);
  vi.spyOn(f.executor, 'status').mockResolvedValue({ execution: 'partial', delivery: 'blocked' });
  expect(await f.reply('查证')).toBe(204);
  expect(f.meta()).toMatchObject({ phase: 'running', status: 'deploying' });
  const body = f.thread[0].body.split('\n\n<!--')[0];
  expect(body).toContain('只有部分变更已确认');
  for (let i = 0; i < 4; i++) {
    await new Promise(r => setTimeout(r, 20));
    await f.handle.drainReconciles();
  }
  await vi.waitFor(() => expect(f.meta()).toMatchObject({ phase: 'sealed', status: 'blocked' }));
  expect(f.thread[0].body.split('\n\n<!--')[0]).toBe(body);
  expect(f.writes).toHaveLength(1);
  expect(f.onCardSettled).toHaveBeenCalledWith(expect.objectContaining({ id: f.id }),
    expect.objectContaining({ execution: 'partial', delivery: 'blocked' }), expect.any(Object));
});

it('continues beyond four settled cards via DeliveryOutbox without a local-file continuation cap', async () => {
  const { receiptDir, signingKey } = setup().settings;
  const { outbox } = fakeOutbox();
  for (let i = 0; i < 5; i++) {
    const f = await asyncCard([60000], { receipts: { receiptDir, signingKey, noteId: 100 + i }, outbox });
    f.finish();
    expect(await f.reply('查证')).toBe(204);
    expect(f.meta()?.status).toBe('done');
    expect(f.ask).toHaveBeenCalledTimes(2);
    await f.handle.close();
  }
});
