import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Attempt, Grant, Receipt, Settlement } from '../../clearinghouse/src/index.ts';
import { GitLabClient, verifyReply, type Note } from '../../gitlab/src/index.ts';
import { Executor, Seals, type Dispatch } from '../../executor/index.ts';
import { digest } from '../../executor/seal.ts';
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
