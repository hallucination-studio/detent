import './offline.ts';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { execution } from '../../channels/executor.ts';
import { createExecutorClient, createExecutorServer, Executor, Seals } from '../index.ts';
import { proposals } from '../proposals.ts';
import { bounds } from '../connectors/types.ts';
import { scenario, scratch, trialLedger } from './delivery-fixture.ts';
import { using } from './fixture.ts';

it('checks RPC authorization, projects capabilities and completes an approval without channel write or DB credentials', async () => {
  const f = scenario(), { ledger } = trialLedger();
  const bearer = randomUUID(), key = randomUUID(), origin = 'https://private.example';
  const host = new Executor(new Seals(scratch(), key), ledger, { assertNotHeld: async () => 0 },
    [{ policy: f.policy, endpoint: f.target, origin }],
    async (_, thread, source) => {
      if (thread.id !== 'discussion' || source !== 'human') throw Error('sensitive ' + key);
      return 'gitlab:7';
    });
  await expect(createExecutorServer(host, 'short')).rejects.toThrow('INVALID_EXECUTOR_TOKEN');
  const server = using(await createExecutorServer(host, bearer));
  const owner = { channel: 'gitlab' as const, permissionDomain: 'ops', projectId: 1, speakerId: '7',
    topic: 'issue/2', threadScope: 'timeline', internal: false, audience: 'internal' as const };
  await expect(createExecutorClient(server.url, randomUUID()).available(owner)).rejects.toThrow('FORBIDDEN');
  expect(() => createExecutorClient('http://external.example', bearer)).toThrow();
  for (const name of ['DETENT_LEDGER_KEY', 'DETENT_TARGET_WRITE_KEY', 'DETENT_CHANGE_DIR', 'DETENT_CHANGE_KEY',
    'MYSQL_HOST', 'MYSQL_USER', 'MYSQL_PASSWORD', 'DETENT_TARGETS']) vi.stubEnv(name, undefined);
  vi.stubEnv('DETENT_EXECUTOR_URL', server.url);
  vi.stubEnv('DETENT_EXECUTOR_TOKEN', bearer);
  vi.stubEnv('DETENT_CARD_KEY', bearer);
  const local = vi.fn();
  expect(() => execution(local)).toThrow('INVALID_CARD_KEY');
  vi.stubEnv('DETENT_CARD_KEY', randomUUID());
  const remote = using(execution(local)!);
  const client = remote.executor;
  expect(await client.available(owner)).toEqual([{ policy: f.policy }]);
  const tools = await proposals(client, owner, vi.fn());
  const sample = await tools.read('db', f.policy.operation, bounds.parse({}));
  expect(sample.status).toBe('ok');
  expect(JSON.stringify(sample)).not.toContain(f.marker);
  const change = await client.prepare(owner, f.policy.operation, { [f.broken]: String(f.limit) });
  const id = change.id;
  expect(await client.change(id)).toEqual(change);
  expect(await client.bound(id)).toBe(false);
  await client.bind(id, owner, 'discussion', 1);
  expect(await client.thread(id)).toMatchObject({ id: 'discussion', root: 1 });
  await expect(client.authorize(id, 'forged')).rejects.toThrow(/^EXECUTOR_REFUSED$/);
  expect(await client.voted(id)).toBe(false);
  const grant = await client.authorize(id, 'human');
  expect(await client.voted(id)).toBe(true);
  expect((await client.commit(id, grant)).execution).toBe('confirmed');
  expect((await client.status(id)).delivery).toBe('blocked');
  f.refresh();
  expect((await client.reconcile(change.effectId)).delivery).toBe('done');
  expect((await client.recordedStatus(id, 'human')).execution).toBe('confirmed');
  expect(f.writes).toHaveLength(1);
  expect(local).not.toHaveBeenCalled();
});
