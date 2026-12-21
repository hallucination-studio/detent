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
import { deliveries, gitlabApprovalVerifier, gitlabAuthority, parseMinApproverAccessLevel } from '../gitlab/delivery.ts';
import { webhook } from '../gitlab/index.ts';
import { cli, localAuthority } from '../cli/index.ts';

const event = { object_kind: 'issue', project: { id: 1 }, user: { id: 7 }, object_attributes: { id: 2, iid: 2, action: 'open' } };
afterEach(() => vi.useRealTimers());
function setup(internalNotesVerified = false) {
  const receiptDir = mkdtempSync(join(tmpdir(), 'decisions-'));
  using({ close: () => rmSync(receiptDir, { recursive: true, force: true }) });
  const notes: Note[] = [], thread: Note[] = [];
  const state = { post: 0, updates: 0, fail: '', member: 40, bot: false, visibility: 'private', created: 0 };
  const client = new GitLabClient({ baseUrl: 'https://git.example', readToken: 'read-secret', collabToken: 'write-secret', internalNotesVerified,
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      if (path.includes('/members/all/')) return Response.json({ id: 7, state: 'active', access_level: state.member, bot: state.bot });
      if (path.endsWith('/projects/1')) return Response.json({ id: 1, visibility: state.visibility });
      if (path.endsWith('/issues/2')) return Response.json({ iid: 2, author: { id: 7 }, title: 'inspect', confidential: false });
      if (path.endsWith('/issues/55')) return Response.json({ iid: 55, project_id: 1, confidential: true });
      if (path.endsWith('/merge_requests/3')) return Response.json({ iid: 3, project_id: 1 });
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
      const note = { body, id: path.endsWith('/discussions') ? 10 : 11, author: { id: 88 },
        internal: JSON.parse(String(init!.body)).internal === true, system: false };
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

async function preparedCard(channel: string, internal = false, minApproverAccessLevel?: number) {
  const fixture = setup(internal);
  const settings = { ...fixture.settings, minApproverAccessLevel };
  const owner: Partition = { channel, permissionDomain: 'ops', projectId: '1',
    topic: channel === 'gitlab' ? 'issue/2' : channel + '/task', threadScope: 'timeline',
    speakerId: channel === 'gitlab' ? '7' : 'system:' + channel, audience: 'confidential', internal };
  const base = 'a'.repeat(40);
  const { ledger } = trialLedger();
  const executor = new Executor(new Seals(settings.receiptDir, crypto.randomUUID()), ledger, { assertNotHeld: async () => 0 },
    [{ policy, origin: 'gateway', endpoint: {
      read: async () => ({ contract: 'detent-cas-v1', version: base, stop: '暂停', stopVerified: true, state: {} }),
      send: vi.fn(), lookup: async () => undefined, healthy: async () => true,
    } }], gitlabAuthority(settings));
  const change = await executor.prepare(owner, policy.operation, { base, files: { 'projects/z.yml': 'value' } });
  return { ...fixture, settings, owner, executor, change, delivery: deliveries(settings, executor) };
}

it('recovers a signed discussion after a lost response on a replica with a different receipt directory', async () => {
  const { settings, owner, executor, change, state } = await preparedCard('gitlab');
  const seals = new Map<string, { body: string; mac: string }>();
  const sealBackend = {
    async putOnce(id: string, body: string, mac: string) {
      if (seals.has(id)) throw Object.assign(Error('duplicate'), { code: 'ER_DUP_ENTRY' });
      seals.set(id, { body, mac });
    },
    get: async (id: string) => seals.get(id), retire: vi.fn(), putFence: vi.fn(),
  };
  const create = settings.client.createDiscussion.bind(settings.client);
  vi.spyOn(settings.client, 'createDiscussion').mockImplementationOnce(async (...args) => {
    await create(...args);
    throw Error('LOST');
  });
  const first = deliveries({ ...settings, sealBackend }, executor);
  await expect(first.preview(change.id, owner, async () => {})).rejects.toThrow('LOST');
  const second = deliveries({ ...settings, receiptDir: setup().settings.receiptDir, sealBackend }, executor);
  await second.preview(change.id, owner, async () => {});
  expect(state.created).toBe(1);
  expect(executor.thread(change.id).id).toBe('thread');
  expect(sealBackend.retire).not.toHaveBeenCalled();
});

it('rechecks the original internal note and the separate approval discussion on update and settlement', async () => {
  const { settings, notes, change, owner, delivery, executor, state } = await preparedCard('gitlab', true);
  const source = { id: 5, author: event.user, body: '核对', system: false, internal: true };
  notes.push(source);
  await delivery.preview(change.id, owner, async () => {}, false, source.id);
  const replica = deliveries(settings, executor);
  const resolve = vi.spyOn(settings.client, 'resolveWriteAudience');
  const check = () => expect(resolve).toHaveBeenCalledWith(1, { kind: 'issue', iid: 2 },
    expect.objectContaining({ internal: true, discussionId: 'thread', sourceNoteId: source.id }));
  await replica.onReconcileUpdate(change, { execution: 'unknown', delivery: 'blocked' }, true);
  check();
  resolve.mockClear();
  const updates = state.updates;
  source.internal = false;
  await expect(replica.onReconcileSettled(change, { execution: 'confirmed', delivery: 'done' })).rejects.toThrow('AUDIENCE_CHANGED');
  expect(state.updates).toBe(updates);
  source.internal = true;
  resolve.mockClear();
  await replica.onReconcileSettled(change, { execution: 'confirmed', delivery: 'done' });
  check();
  expect(state.updates).toBe(updates + 1);
});

it('allows a Developer to reject only at the configured minimum', async () => {
  expect(parseMinApproverAccessLevel()).toBeUndefined();
  expect(parseMinApproverAccessLevel(' 30 ')).toBe(30);
  expect(parseMinApproverAccessLevel('50')).toBe(50);
  for (const invalid of ['29', '30.5', '51', '30x']) {
    expect(() => parseMinApproverAccessLevel(invalid)).toThrow('INVALID_MIN_ACCESS_LEVEL');
  }
  const { settings, state, owner, change, executor, delivery } = await preparedCard('gitlab');
  await delivery.preview(change.id, owner, async () => {});
  state.member = 30;
  const room = { ...owner, threadScope: 'discussion/thread' };
  await expect(delivery.reply(change.id, 'reject', room, 33, async () => {})).rejects.toThrow('NOT_HUMAN');
  const configured = deliveries({ ...settings, minApproverAccessLevel: 30 }, executor);
  await configured.reply(change.id, 'reject', room, 33, async () => {});
  await expect(delivery.reply(change.id, 'approve', room, 34, async () => {})).rejects.toThrow('ALREADY_REJECTED');
});

it('binds one confidential webhook card without changing its owner and verifies the Developer vote there', async () => {
  const { settings, state, thread, owner, change, executor } = await preparedCard('webhook', false, 30);
  const create = vi.spyOn(settings.client, 'createIssue').mockResolvedValue({
    iid: 55, project_id: 1, confidential: true, labels: [], web_url: '',
  });
  const handler = using(webhook({ ...settings, brain: { executor } as unknown as Colleague }));
  await expect(handler.previewChange(change.id, owner, async () => false)).rejects.toThrow('AUDIENCE_CHANGED');
  expect(create).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) expect(await handler.previewChange(change.id, owner, async () => true)).toBe('restricted');
  expect(create).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({ confidential: true }));
  expect(state.created).toBe(1);
  expect(executor.change(change.id).owner).toEqual(owner);
  const bound = executor.thread(change.id);
  expect(bound.approvalLocation).toEqual({ projectId: 1, topic: { kind: 'issue', iid: 55 } });
  state.member = 30;
  const at = new Date().toISOString();
  thread.push({ id: 51, body: '同意 ' + change.id, author: event.user, system: false, internal: false,
    created_at: at, updated_at: at, type: 'DiscussionNote' });
  const raw = JSON.stringify({ id: 51, speaker: 7 });
  await expect(gitlabAuthority({ ...settings, minApproverAccessLevel: undefined })(change, bound, raw)).rejects.toThrow('NOT_HUMAN');
  vi.stubEnv('GITLAB_MIN_ACCESS_LEVEL', '30');
  const verifier = gitlabApprovalVerifier({ ...settings, minApproverAccessLevel: undefined });
  await expect(verifier.verify({ change, thread: bound, source: raw, challengeDigest: 'challenge' }))
    .resolves.toMatchObject({ approved: true, approverId: 'gitlab:7' });
  await expect(executor.authorizeVote(change.id, raw)).resolves.toMatchObject({ ready: true });
});

it('settles a delegated wakeup without trying to edit a nonexistent GitLab discussion', async () => {
  const { settings, owner, change, executor } = await preparedCard('schedule');
  executor.bind(change.id, owner, 'policy:propose', 0);
  const onCardSettled = vi.fn();
  const delivery = deliveries({ ...settings, onCardSettled }, executor);
  const read = vi.spyOn(settings.client, 'getDiscussion');
  await delivery.onReconcileUpdate(change, { execution: 'unknown', delivery: 'blocked' }, true);
  await delivery.onReconcileSettled(change, { execution: 'confirmed', delivery: 'done' });
  expect(onCardSettled).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
});

it('limits scheduled approval cards to verified, allowed destinations including MRs', async () => {
  const { state, owner, change, delivery, executor } = await preparedCard('schedule');
  const preview = (projectId: number) => delivery.preview(change.id, owner, async () => {}, false, undefined,
    { projectId, topic: { kind: 'mr', iid: 3 } });
  await expect(preview(9)).rejects.toThrow('WRONG_TOPIC');
  state.visibility = 'public';
  await expect(preview(1)).rejects.toThrow('WRONG_AUDIENCE');
  expect(state.created).toBe(0);
  state.visibility = 'private';
  expect(await preview(1)).toBe('waiting_approval');
  expect(executor.thread(change.id).approvalLocation).toEqual({ projectId: 1, topic: { kind: 'mr', iid: 3 } });
});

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
    change: () => ({ id: 'D-12345678', operation: 'run', payload: {}, delegateReady: true }), voted: () => false,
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

it('refuses delegated auto-approve when delegateReady is not explicitly true', async () => {
  const { settings, thread } = setup();
  const authorizeByPolicy = vi.fn(async () => 'grant');
  const commit = vi.fn(async () => ({ execution: 'confirmed' }));
  const executor = {
    change: () => ({
      id: 'D-12345678', operation: 'run', target: 'run', impact: 'update', units: 1,
      expectedVersion: 'v1', unknowns: 'unknown', stop: 'revert', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      payload: {}, owner: { channel: 'gitlab', permissionDomain: 'ops', projectId: 1, topic: 'issue/2', threadScope: 'timeline', speakerId: '7', audience: 'confidential', internal: false },
    }),
    bound: async () => false,
    bind: async () => undefined,
    thread: async () => ({ id: 'thread', root: 10, boundAt: 0 }),
    status: async () => ({ execution: 'waiting', delivery: 'blocked' }),
    voted: async () => false,
    available: () => [{ policy: { operation: 'run', delegatedAutoApprove: true, action: { kind: 'adapter' } } }],
    authorizeByPolicy,
    commit,
  };
  const brain = { executor, async ask(_: Partition, __: string, ___: unknown, reference: (id: string) => void) {
    reference('D-12345678');
    return 'needs approval';
  } } as unknown as Colleague;
  expect(await webhook({ ...settings, brain })(event)).toBe(204);
  expect(authorizeByPolicy).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  expect(thread).toHaveLength(1);
  expect(thread[0].body).toContain('同意 D-12345678');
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
    async enqueue(input: {
      effectId: string; changeId: string; mode: ReconcileJobRecord['mode']; expiresAt: string; nextAttemptAt?: string;
      permissionDomain?: string; channel?: string;
    }) {
      const existing = [...jobs.values()].find(j => j.effectId === input.effectId);
      if (existing) return { inserted: false, job: existing };
      const dueAtMs = input.nextAttemptAt ? Date.parse(input.nextAttemptAt) : Date.now();
      const job: MutableJob = {
        jobId: 'job-' + crypto.randomUUID(),
        effectId: input.effectId,
        changeId: input.changeId,
        permissionDomain: input.permissionDomain ?? 'hub',
        channel: input.channel ?? '',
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
    async claimNext(_owner: string, _leaseMs: number, _nowIso?: string, filter?: { onlyKinds?: readonly string[]; excludeKinds?: readonly string[] }) {
      const next = [...rows.values()].find(r =>
        r.state === 'PENDING' &&
        (!filter?.onlyKinds || filter.onlyKinds.includes(r.kind)) &&
        (!filter?.excludeKinds || !filter.excludeKinds.includes(r.kind)));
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
  const { queue: reconcileQueue, jobs: reconcileJobs } = fakeReconcileQueue();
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
    reconcileQueue, reconcileJobs, finish() { ready = true; } };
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

it('continues on unknown and confirmed settlements despite a watch, without replaying the change', async () => {
  const f = await asyncCard([10, 10], { watching: true });
  for (let i = 0; i < 4; i++) {
    await new Promise(r => setTimeout(r, 20));
    if (i === 2) {
      expect(f.lookup).toHaveBeenCalledTimes(3);
      for (const job of f.reconcileJobs.values()) job.expiresAt = new Date(Date.now() - 1).toISOString();
    }
    await f.handle.drainReconciles();
  }
  await vi.waitFor(() => expect(f.meta()).toMatchObject({ phase: 'sealed', status: 'blocked' }));
  expect(f.thread[0].body).toContain('`查证 ' + f.id + '`');
  expect(f.lookup).toHaveBeenCalledTimes(4); // Final read-only lookup at expiry.
  expect(f.writes).toHaveLength(1);
  expect(f.resolve).not.toHaveBeenCalled();
  expect(f.onCardSettled).toHaveBeenCalledWith(expect.objectContaining({ id: f.id }),
    expect.objectContaining({ execution: 'unknown', delivery: 'blocked' }), expect.any(Object));
  expect(f.ask).toHaveBeenCalledTimes(2);
  expect(f.ask.mock.calls[1][0]).toEqual(f.owner);
  expect(f.ask.mock.calls[1][1]).toContain('禁止盲目重发');
  f.finish();
  expect(await f.reply('查证')).toBe(204);
  expect(f.meta()?.status).toBe('done');
  expect(f.ask).toHaveBeenCalledTimes(3);
  expect(f.ask.mock.calls[2][0]).toEqual(f.owner);
  expect(f.ask.mock.calls[2][1]).toContain(f.id + '（propose）已审批并确认执行完成');
  expect(f.writes).toHaveLength(1);
});

it('keeps polling unresolved long-running work beyond the delay list until expiresAt', async () => {
  const f = await asyncCard([10, 10]);
  for (let i = 0; i < 4; i++) {
    await new Promise(r => setTimeout(r, 20));
    await f.handle.drainReconciles();
  }
  expect(f.lookup).toHaveBeenCalledTimes(5);
  expect(f.meta()).toMatchObject({ phase: 'running', status: 'deploying' });
  expect(f.onCardSettled).not.toHaveBeenCalled();
  f.finish();
  await new Promise(r => setTimeout(r, 20));
  await f.handle.drainReconciles();
  await vi.waitFor(() => expect(f.meta()).toMatchObject({ phase: 'sealed', status: 'done' }));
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
    if (i === 2) for (const job of f.reconcileJobs.values()) job.expiresAt = new Date(Date.now() - 1).toISOString();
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
