import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, it, vi } from 'vitest';
import { assemble, verifyReply, type OutboundPart } from '../../gitlab/src/index.ts';
import type { MysqlWebhookInbox } from '../../executor/relay/control-plane.ts';
import type { Colleague } from '../colleague.ts';
import { gitlabEventKey } from '../gitlab/events.ts';
import { createGitLabWebhookServer, webhook } from '../gitlab/index.ts';

import { using, scratch, proposal, receipt } from './fixtures.ts';
import type { CaseRecord, ClaimedWakeup } from '../../executor/relay/store.ts';
import { hubGovernanceSchema, type GatewayService } from '../../executor/contracts.ts';
import type { GitLabClient, Note } from '../../gitlab/src/index.ts';

function discussion(title: string) {
  const timeline: Note[] = [];
  const client = {
    checkSpeakerAccess: async () => true,
    resolveWriteAudience: async () => ({ verified: true, level: 'internal', internal: false }),
    getIssue: async () => ({ iid: 2, title, author: { id: 7 } }),
    listNotes: async () => timeline,
    async createNote(_project: number, _topic: unknown, parts: { value: string }[]) {
      const note = { id: 1, author: { id: 8 }, system: false, internal: false, body: parts.map(p => p.value).join('') };
      timeline.push(note);
      return note;
    },
  } as unknown as GitLabClient;
  return { timeline, settings: { client, projectId: 1, botId: 8, signingKey: crypto.randomUUID(),
    permissionDomain: 'ops', receiptDir: scratch(), secret: 'hook-secret' } };
}

// Drive the real HTTP handler with a readable request, without a port or network.
const transport = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock('../../executor/server.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../executor/server.ts')>(), listen: transport.listen,
}));
transport.listen.mockImplementation(async () => ({ close: vi.fn() }));

const event = { user: { id: 7 }, project: { id: 1 }, object_kind: 'issue', object_attributes: { id: 2, iid: 2, action: 'open' } };

function fakeMysqlInbox() {
  const rows = new Map<string, { eventKey: string; payload: unknown; state: string; attempts: number; source: string }>();
  const inbox = {
    async submit(eventKey: string, payload: unknown, _now?: string, source = 'webhook') {
      const existing = rows.get(eventKey);
      if (existing) {
        return { status: JSON.stringify(existing.payload) === JSON.stringify(payload) ? 'duplicate' as const : 'conflict' as const };
      }
      rows.set(eventKey, { eventKey, payload, state: 'PENDING', attempts: 0, source });
      return { status: 'accepted' as const };
    },
    async claimNext(_owner: string, _leaseMs: number, _now?: string, source?: string) {
      const next = [...rows.values()].find(r => r.state === 'PENDING' && (source === undefined || r.source === source));
      if (!next) return undefined;
      next.state = 'CLAIMED';
      next.attempts++;
      return { eventKey: next.eventKey, payload: next.payload, attempts: next.attempts };
    },
    async markDone(eventKey: string, _owner: string, conflict = false) {
      const row = rows.get(eventKey);
      if (row) row.state = conflict ? 'CONFLICT' : 'DELIVERED';
    },
    async markFailed(eventKey: string) {
      const row = rows.get(eventKey);
      if (row) row.state = 'PENDING';
    },
  } as unknown as MysqlWebhookInbox;
  return { inbox, rows };
}

it('persists GitLab webhooks into MysqlWebhookInbox with source=gitlab, deduplicates retries, and drains cleanly', async () => {
  const { settings, timeline } = discussion('mysql inbox turn');
  const { inbox, rows } = fakeMysqlInbox();
  const ask = vi.fn(async () => 'final observation');
  const brain = { ask } as unknown as Colleague;
  const server = using(await createGitLabWebhookServer({ ...settings, brain, inbox, drainIntervalMs: 25 }));
  const handler = transport.listen.mock.calls.at(-1)![0];
  const post = async (data: unknown) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), {
      url: '/webhooks/gitlab', method: 'POST', headers: { 'x-gitlab-token': settings.secret },
    });
    const res = { status: 0, writeHead(status: number) { this.status = status; return this; }, end: vi.fn() };
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return res.status;
  };
  expect(await post({})).toBe(400);
  expect(await Promise.all([post(event), post(event)])).toEqual([202, 202]);
  const key = gitlabEventKey(event as Parameters<typeof gitlabEventKey>[0]);
  expect(rows.size).toBe(1);
  expect(rows.get(key)?.source).toBe('gitlab');
  await vi.waitFor(() => expect(rows.get(key)?.state).toBe('DELIVERED'), { timeout: 4000 });
  expect(ask).toHaveBeenCalledOnce();
  expect(timeline).toHaveLength(1);
  expect(timeline[0].body).toContain('final observation');
  expect(verifyReply(timeline[0].body, settings.signingKey)?.phase).toBe('sealed');
  await server.close();
});

it('recovers a pending inbox item on drainInbox, enforces source scoping, and marks permanent errors as CONFLICT', async () => {
  const { settings, timeline } = discussion('recover');
  const { inbox, rows } = fakeMysqlInbox();
  const key = gitlabEventKey(event as Parameters<typeof gitlabEventKey>[0]);
  await inbox.submit(key, { kind: 'gitlab', event }, undefined, 'gitlab');
  // Seed an IM row and an unconfigured webhook row on the shared inbox.
  await inbox.submit('im-key-1', { kind: 'im', message: { text: 'hello' } }, undefined, 'im');
  await inbox.submit('other-hook-1', { kind: 'generic', source: 'unconfigured', envelope: {} }, undefined, 'unconfigured');

  const ask = vi.fn(async () => 'recovered');
  const server = using(await createGitLabWebhookServer({ ...settings, brain: { ask } as unknown as Colleague, inbox }));
  await server.drainInbox();
  expect(rows.get(key)?.state).toBe('DELIVERED');
  expect(rows.get('im-key-1')?.state).toBe('PENDING');
  expect(rows.get('other-hook-1')?.state).toBe('PENDING');
  expect(timeline[0].body).toContain('recovered');
  expect(ask).toHaveBeenCalledOnce();

  const badEvent = { ...event, project: { id: 999 }, object_attributes: { ...event.object_attributes, id: 99 } };
  const badKey = gitlabEventKey(badEvent as Parameters<typeof gitlabEventKey>[0]);
  await inbox.submit(badKey, { kind: 'gitlab', event: badEvent }, undefined, 'gitlab');
  await server.drainInbox();
  expect(rows.get(badKey)?.state).toBe('CONFLICT');
  await server.close();
});

it.each([false, true])('settles a held approval once and keeps the card pending (lost notice response = %s)', async lost => {
  const { settings } = discussion('held');
  const { inbox, rows } = fakeMysqlInbox();
  const p = proposal();
  const root: Note = { id: 1, author: { id: settings.botId }, internal: false, system: false, body: '' };
  const notes = [root];
  const thread = { id: 'abc', individual_note: false, notes };
  const replyDiscussion = vi.fn(async (_pid, _topic, _id, parts: OutboundPart[]) => {
    notes.push({ ...root, id: 3, body: assemble(parts) });
    if (lost) throw Error('GITLAB_TRANSIENT');
  });
  Object.assign(settings.client, {
    humanMember: async () => true, getDiscussion: async () => thread, getNote: async () => notes[1], replyDiscussion,
    createDiscussion: async (_pid: number, _topic: unknown, parts: OutboundPart[]) => { root.body = assemble(parts); return thread; },
    updateNote: async (_pid: number, _topic: unknown, _id: number, parts: OutboundPart[]) => { root.body = assemble(parts); return root; },
  });
  let bound = false;
  const authorizeVote = vi.fn().mockRejectedValue(Error('PROTECTION_HELD')), commit = vi.fn();
  const gateway = { proposal: () => p, bound: () => bound, bind: () => { bound = true; },
    thread: () => ({ id: thread.id, root: root.id, boundAt: 1 }), receipt: vi.fn(), voted: () => false, authorizeVote, commit };
  const server = using(webhook({ ...settings, brain: { gateway, pendingProposalIds: async () => [p.id] } as unknown as Colleague, inbox, cardKey: crypto.randomUUID() }));
  await server.previewProposal(p.id, p.owner, async () => true);
  const original = root.body;
  const time = new Date().toISOString();
  notes.push({ ...root, id: 2, author: { id: 12 }, body: '同意', created_at: time, updated_at: time });
  const approval = { object_kind: 'note', project: { id: 1 }, issue: { iid: 2 }, user: { id: 12 },
    object_attributes: { id: 2, discussion_id: thread.id, noteable_type: 'Issue', type: 'DiscussionNote' } };
  await inbox.submit('held', { kind: 'gitlab', event: approval }, undefined, 'gitlab');
  await server.drainInbox();
  expect(await server.drainInbox()).toBe(0);
  expect(rows.get('held')).toMatchObject({ state: 'CONFLICT', attempts: 1 });
  expect(authorizeVote).toHaveBeenCalledOnce();
  expect(notes[2].body).toContain('PROTECTION_HELD');
  expect(verifyReply(notes[2].body, settings.signingKey)).toMatchObject({ phase: 'sealed', status: 'blocked' });
  expect(await server(approval)).toBe(409);
  expect(replyDiscussion).toHaveBeenCalledOnce();
  expect(commit).not.toHaveBeenCalled();
  expect(root.body).toBe(original);
  expect(verifyReply(root.body, settings.signingKey)?.status).toBe('waiting_approval');
});

it('checks inbound IM signatures in the real handler without an open network listener', async () => {
  const secret = crypto.randomUUID();
  const { startIm } = await import('../im/main.ts');
  for (const name of ['DETENT_EXECUTOR_URL', 'DETENT_CONTROL_MYSQL_DATABASE', 'MYSQL_DATABASE', 'DETENT_GIT_REPO',
    'DETENT_IM_ACCESS_CHECK_URL', 'DETENT_IM_CHANNEL', 'DETENT_WEBHOOK_SOURCES', 'DETENT_WEBHOOK_SOURCES_FILE'])
    vi.stubEnv(name, undefined);
  vi.stubEnv('DETENT_IM_SIGNING_SECRET', secret);
  vi.stubEnv('DEEPSEEK_API_KEY', crypto.randomUUID());
  vi.stubEnv('DETENT_IM_REQUIRE_MENTION', 'true');
  vi.stubEnv('DETENT_IM_OUTBOUND_URL', 'https://chat.example/webhook');
  let close;
  try {
    close = await startIm();
    const handler = transport.listen.mock.calls.at(-1)![0];
    const body = JSON.stringify({ workspaceId: 'one', threadId: 't', senderId: 'alice', messageId: 'm',
      text: 'quiet', mentionedBot: false, timestamp: new Date().toISOString() });
    async function post(signature?: string) {
      const req = Object.assign(Readable.from([Buffer.from(body)]), {
        url: '/webhooks/im', method: 'POST', headers: { 'x-detent-signature': signature },
      });
      const res = { status: 0, writeHead(status: number) { this.status = status; return this; }, end: vi.fn() };
      await handler(req, res);
      return res.status;
    }
    expect(await post()).toBe(403);
    expect(await post('sha256=bad')).toBe(403);
    expect(await post('sha256=' + createHmac('sha256', secret).update(body).digest('hex'))).toBe(204);
  } finally { vi.unstubAllEnvs(); await close?.(); }
});

it('uses the configured IM target for unattended answers and requires the bound thread for settlement', async () => {
  const { startIm } = await import('../im/main.ts');
  const config = await import('../config.ts');
  const engine = await import('../engine.ts');
  const storage = await import('../../storage/src/index.ts');
  const { Colleague } = await import('../colleague.ts');
  const { DeliveryOutbox } = await import('../../executor/relay/control-plane.ts');
  const { RelayStore } = await import('../../executor/relay/store.ts');
  vi.spyOn(RelayStore.prototype, 'findCaseByIdentity').mockResolvedValue(undefined);
  const record = { originChannel: 'schedule', permissionDomain: 'ops', originProjectId: 'app',
    threadScope: 'daily', originTopic: 'schedule/daily/now', audience: 'internal', internal: false,
    speakerId: 'system:scheduler' } as CaseRecord;
  const p = proposal({ owner: engine.caseOwner(record) });
  const thread = vi.fn(() => ({ id: 'review', root: 0, boundAt: 1 }));
  const gateway = { proposal: () => p, thread } as unknown as GatewayService;
  let imThreadId: string | undefined;
  const currentGovernance = () => hubGovernanceSchema.parse({
    projects: { app: { owners: ['ops'], repos: [77] } },
    wakeups: [{ kind: 'schedule', project: 'app', id: 'daily', cron: '0 9 * * *', prompt: 'check',
      ...(imThreadId && { notifyTarget: { imThreadId } }) }],
  });
  vi.stubEnv('DETENT_PERMISSION_DOMAIN', 'ops');
  vi.stubEnv('DETENT_IM_SIGNING_SECRET', crypto.randomUUID());
  vi.stubEnv('DETENT_IM_APPROVAL_SECRET', crypto.randomUUID());
  vi.stubEnv('DETENT_IM_ALLOWED_APPROVERS', 'ops');
  vi.stubEnv('DETENT_IM_OUTBOUND_URL', 'https://chat.example/webhook');
  vi.stubEnv('DETENT_IM_APPROVAL_THREAD', 'review');
  vi.stubEnv('DETENT_IM_ALLOWED_WORKSPACES', 'app');
  vi.stubEnv('DEEPSEEK_API_KEY', crypto.randomUUID());
  vi.stubEnv('BOT_TURN_KEY', crypto.randomUUID());
  vi.spyOn(config, 'remoteGateway').mockReturnValue(gateway);
  vi.spyOn(config, 'controlDatabase').mockReturnValue('test');
  vi.spyOn(config, 'channelArtifacts').mockReturnValue({});
  vi.spyOn(config, 'openChannelHub').mockResolvedValue({ currentGovernance, currentHub: () => undefined,
    close: vi.fn(), resolveProjectConfig: () => undefined });
  vi.spyOn(storage, 'createRoleMysqlClient').mockReturnValue({ close: vi.fn() } as unknown as import('../../storage/src/index.ts').MysqlClient);
  const create = vi.spyOn(engine, 'createChannelEngine');
  const ask = vi.spyOn(Colleague.prototype, 'ask').mockResolvedValue('checked');
  const enqueue = vi.spyOn(DeliveryOutbox.prototype, 'enqueue').mockImplementation(vi.fn());
  vi.spyOn(DeliveryOutbox.prototype, 'claimNext').mockResolvedValue(undefined);
  const close = await startIm();
  try {
    const { handleWakeup } = create.mock.calls[0][0];
    const run = (settled: boolean) => handleWakeup(record, {
      dshMessageId: crypto.randomUUID(), kind: settled ? 'APPROVAL_SETTLED' : 'WEBHOOK',
      payload: { source: 'test', summary: 'check', ...(settled && { proposalId: p.id, receipt: receipt(p) }) },
    } as ClaimedWakeup, async () => undefined);
    await run(false);
    expect(enqueue).not.toHaveBeenCalled();
    imThreadId = 'reports';
    await run(false);
    expect(enqueue.mock.calls[0][0]).toMatchObject({ destination: 'app:reports', payload: { msg: { body: 'checked' } } });
    thread.mockReturnValueOnce({ id: 'rogue', root: 0, boundAt: 1 });
    await run(true);
    expect(enqueue).toHaveBeenCalledOnce();
    await run(true);
    expect(enqueue.mock.calls[1][0]).toMatchObject({ destination: 'app:review' });
    expect(thread).toHaveBeenCalledWith(p.id);

    ask.mockRejectedValueOnce(Error('MIRROR_SYNC_FAILED'));
    await expect(run(false)).rejects.toThrow('MIRROR_SYNC_FAILED');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    ask.mockImplementationOnce(async (_room, _input, _verify, _onProposal, _source, options) => {
      options?.onMutation?.();
      throw Error('GATEWAY_UNAVAILABLE');
    });
    await expect(run(false)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('IM_POST_MUTATION_ERROR', 'GATEWAY_UNAVAILABLE');
    ask.mockImplementationOnce(async (_room, _input, _verify, _onProposal, _source, options) => {
      options?.onMutation?.();
      return 'checked';
    });
    enqueue.mockRejectedValueOnce(Error('ER_LOCK_DEADLOCK'));
    await expect(run(false)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('IM_POST_MUTATION_ERROR', 'ER_LOCK_DEADLOCK');
  } finally { await close(); }
});

it('does not block inbox workers on in-flight wakeup turns during push or pipeline webhooks', async () => {
  const { settings, timeline } = discussion('unblocked issue');
  const { inbox, rows } = fakeMysqlInbox();
  const unblockWakeup = Promise.withResolvers<string>();
  const wakeupStarted = Promise.withResolvers<void>();
  const ask = vi.fn(async (_room: unknown, input: string) => {
    if (input.includes('目标已确认执行')) {
      wakeupStarted.resolve();
      return unblockWakeup.promise;
    }
    return 'issue handled immediately';
  });
  const p = proposal({ owner: { channel: 'gitlab', permissionDomain: 'ops', projectId: 1, topic: 'mr/3',
    threadScope: 'timeline', speakerId: '7', audience: 'internal', internal: false } });
  let claimed = false;
  const relay = {
    async claimNextWakeup() {
      if (claimed) return undefined;
      claimed = true;
      return { wakeupId: 'w1', caseId: 'c1', generation: 1, dshMessageId: 'm1', kind: 'APPROVAL_SETTLED',
        payload: { source: 'gateway', summary: '目标已确认执行。', proposalId: p.id, receipt: receipt(p),
          data: { speakerId: '7', level: 'internal', carrier: 'git', project: 'ops' } } } as unknown as ClaimedWakeup;
    },
    async getCase() {
      return { caseId: 'c1', permissionDomain: 'ops', originChannel: 'gitlab', originProjectId: '1',
        originTopic: 'mr/3', threadScope: 'timeline', speakerId: 'shared-thread', audience: 'internal',
        internal: false, status: 'ACTIVE', watches: [] } as unknown as CaseRecord;
    },
    markWakeupAdmitted: async () => undefined,
    settleWakeup: async () => undefined,
    findCasesByWatch: async () => [],
    findCaseByIdentity: async () => undefined,
  };
  const server = using(webhook({ ...settings, brain: { ask } as unknown as Colleague, inbox,
    relay: relay as unknown as import('../../executor/relay/store.ts').RelayStore, maxConcurrentInbox: 2 }));
  const slowWakeup = server.drainWakeups();
  await wakeupStarted.promise;

  for (let i = 1; i <= 3; i++) {
    await inbox.submit('push-' + i, { kind: 'gitlab', event: { object_kind: 'push', project: { id: 1 },
      before: 'a'.repeat(40), after: String(i).padStart(40, 'b'), ref: 'refs/heads/main' } }, undefined, 'gitlab');
  }
  await inbox.submit('issue-2', { kind: 'gitlab', event }, undefined, 'gitlab');

  await server.drainInbox();
  for (const key of ['push-1', 'push-2', 'push-3', 'issue-2']) {
    expect(rows.get(key)?.state).toBe('DELIVERED');
  }
  expect(timeline[0]?.body).toContain('issue handled immediately');

  unblockWakeup.resolve('wakeup settled');
  await slowWakeup;
});
