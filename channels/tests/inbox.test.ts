import '../../executor/tests/offline.ts';
import { expect, it, vi } from 'vitest';
import { verifyReply } from '../../gitlab/src/index.ts';
import { discussion } from '../../executor/tests/delivery-fixture.ts';
import { using } from '../../executor/tests/fixture.ts';
import type { MysqlWebhookInbox } from '../../executor/relay/control-plane.ts';
import type { Colleague } from '../colleague.ts';
import { gitlabEventKey } from '../gitlab/events.ts';
import { createGitLabWebhookServer } from '../gitlab/index.ts';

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
  const post = async (data: unknown) => (await fetch(server.url + '/webhook', { method: 'POST',
    headers: { 'x-gitlab-token': settings.secret }, body: JSON.stringify(data) })).status;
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
