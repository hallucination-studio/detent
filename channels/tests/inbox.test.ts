import '../../executor/tests/offline.ts';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { verifyReply } from '../../gitlab/src/index.ts';
import { discussion, scratch } from '../../executor/tests/delivery-fixture.ts';
import { using } from '../../executor/tests/fixture.ts';
import type { Colleague } from '../colleague.ts';
import { WebhookInbox } from '../gitlab/inbox.ts';
import { createGitLabWebhookServer } from '../gitlab/index.ts';

const event = { user: { id: 7 }, project: { id: 1 }, object_kind: 'issue', object_attributes: { id: 2, iid: 2, action: 'open' } };

it('acknowledges slow duplicate deliveries once, updates the running Note and drains at close', async () => {
  const { settings, timeline } = discussion('long turn');
  const answer = Promise.withResolvers<string>();
  const ask = vi.fn(() => answer.promise);
  const brain = { ask } as unknown as Colleague;
  const server = using(await createGitLabWebhookServer({ ...settings, brain, ackTimeoutMs: 20 }));
  const post = async (data: unknown) => (await fetch(server.url + '/webhook', { method: 'POST',
    headers: { 'x-gitlab-token': settings.secret }, body: JSON.stringify(data) })).status;
  const path = join(settings.receiptDir, 'inbox');
  try {
    expect(await post({})).toBe(400);
    expect(await Promise.all([post(event), post({ ...event, extra: 'not persisted' })])).toEqual([202, 202]);
    const files = readdirSync(path);
    expect(files).toHaveLength(1);
    expect(statSync(join(path, files[0])).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(path, files[0]), 'utf8'))).toEqual(event);
    expect(ask).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(timeline).toHaveLength(1), { timeout: 4000 });
    expect(verifyReply(timeline[0].body, settings.signingKey)?.phase).toBe('running');
  } finally { answer.resolve('final observation'); }
  await server.close();
  expect(timeline).toHaveLength(1);
  expect(timeline[0].body).toContain('final observation');
  expect(verifyReply(timeline[0].body, settings.signingKey)?.phase).toBe('sealed');
  expect(readdirSync(path)).toEqual([]);
});

it('recovers an unfinished persisted event at startup and removes terminal results', async () => {
  const { settings, timeline } = discussion('crash');
  const pending = new WebhookInbox(settings.receiptDir, async () => { throw Error('INTERRUPTED'); });
  await expect(pending.submit(event)).rejects.toThrow('INTERRUPTED');
  await pending.close();
  const ask = vi.fn(async () => 'recovered');
  const server = await createGitLabWebhookServer({ ...settings, brain: { ask } as unknown as Colleague });
  await server.close();
  expect(timeline[0].body).toContain('recovered');
  expect(ask).toHaveBeenCalledOnce();
  expect(readdirSync(join(settings.receiptDir, 'inbox'))).toEqual([]);
  for (const status of [204, 409]) {
    const dir = scratch();
    const inbox = new WebhookInbox(dir, async () => status);
    expect(await inbox.submit(event, 5000)).toEqual({ status });
    await inbox.close();
    expect(readdirSync(join(dir, 'inbox'))).toEqual([]);
  }
});
