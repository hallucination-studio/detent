import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, it, vi } from 'vitest';
import { verifyReply } from '../../gitlab/src/index.ts';
import type { MysqlWebhookInbox } from '../../executor/relay/control-plane.ts';
import type { Colleague } from '../colleague.ts';
import { gitlabEventKey } from '../gitlab/events.ts';
import { createGitLabWebhookServer } from '../gitlab/index.ts';

import { using, scratch } from './fixtures.ts';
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
