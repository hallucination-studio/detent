import './offline.ts';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { execution } from '../../channels/executor.ts';
import { createExecutorClient, createExecutorServer, createObserve, Executor, Seals } from '../index.ts';
import { proposals } from '../proposals.ts';
import { adapterModule } from './adapter-fixture.ts';
import { bounds, observation } from '../connectors/types.ts';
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

function mcpCaller(url: string, bearer: string) {
  return async (name: string, args: Record<string, unknown> = {}) => {
    const res = await fetch(url + '/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { result: { content: Array<{ text: string }> } };
    return JSON.parse(body.result.content[0].text);
  };
}

it('returns only allowlisted error codes and hides arbitrary failures', async () => {
  const obs = using(await createObserve({}, async () => true, {
    operations: [], read: vi.fn(), status: vi.fn(),
    prepare: async operation => { throw Error(operation); },
  }));
  const call = mcpCaller(obs.url, obs.issue({ sessionId: 's', speakerId: 'u', permissionDomain: 'ops',
    audience: 'internal', expiresAt: Date.now() + 60_000 }).token);
  for (const code of ['PLAN_BLOCKED', 'ACCESS_DENIED', 'UNAUTHORIZED_ASSET', 'AUDIENCE_DENIED']) {
    const sample = await call('prepare', { operation: code, candidate: {} });
    expect(sample).toMatchObject({ source: 'input', status: code === 'PLAN_BLOCKED' ? 'unavailable' : 'unauthorized',
      data: { code } });
    expect(sample.summary).toContain('（' + code + '）');
  }
  for (const operation of ['PLAN_BLOCKED:private-message', 'constructor', 'toString']) {
    const sample = await call('prepare', { operation, candidate: {} });
    expect(sample).toMatchObject({ source: 'scope', status: 'unavailable', summary: '无法核实请求或目标' });
    expect(sample).not.toHaveProperty('data');
    expect(JSON.stringify(sample)).not.toContain(operation);
  }
});

it('distinguishes an absent git source without identifying hidden aliases', async () => {
  const obs = using(await createObserve({
    repos: { hidden: { repo: '/private/path', level: 'restricted' } },
  }, async () => true));
  const caller = (audience: 'internal' | 'restricted', server = obs) => mcpCaller(server.url, server.issue({
    sessionId: audience, speakerId: 'u', permissionDomain: 'ops', audience, expiresAt: Date.now() + 60_000,
  }).token);
  const call = caller('internal');
  const absent = { status: 'unconfigured', source: 'git', summary: '未配置对应仓库只读源' };
  expect(await call('observe_git_read', { operation: 'tree' })).toMatchObject(absent);
  expect(await caller('restricted')('observe_git_read', { operation: 'tree', repo: 'unknown' })).toMatchObject(absent);
  const empty = caller('internal', using(await createObserve({}, async () => true)));
  for (const repo of ['hidden', 'unknown']) {
    const sample = await call('observe_git_read', { operation: 'tree', repo });
    expect(sample).toMatchObject({ status: 'unauthorized', source: 'scope', summary: '当前身份或受众不可见' });
    const control = await empty('observe_git_read', { operation: 'tree', repo });
    expect({ ...sample, observedAt: null }).toEqual({ ...control, observedAt: null });
    expect(JSON.stringify(sample)).not.toMatch(/hidden|private|restricted/);
  }
});

it('exposes only atomic proposal tools and enforces audience ceilings', async () => {
  const prepared: Array<{ operation: string; candidate: unknown }> = [];
  const adapter = (binding: string, key: string, adapterId: string, level: 'internal' | 'confidential' = 'internal') => ({
    key, adapterId, level, resourceSlots: {},
    adapter: adapterModule({ id: adapterId, version: 1, effect: 'read', carrier: 'http', binding, resourceType: 'repo' }, 'export const reads = () => []'),
  });
  const operations = ['one.ci.build', 'two.ci.retry', 'one.git.push'].map(operation => ({
    operation, kind: 'adapter' as const, target: 'repo', input: { binding: operation.split('.')[1],
      carrier: 'http' as const, resourceType: 'repo', effect: 'write' as const, fields: {} },
  }));
  const obs = using(await createObserve({
    adapters: [adapter('ci', 'one', 'build'), adapter('ci', 'two', 'jobs'), adapter('git', 'one', 'branch'),
      adapter('ci', 'private', 'build', 'confidential')],
    http: [{ name: 'pub', baseUrl: 'https://pub.example', paths: ['/ok'], level: 'public', maxStalenessSeconds: 60 },
      { name: 'sec', baseUrl: 'https://sec.example', paths: ['/ok'], level: 'confidential', maxStalenessSeconds: 60 }],
    audiences: [
      { id: 'internal-room', level: 'confidential', maxClassification: 'internal' },
      { id: 'public-room', level: 'public' },
    ],
  }, async () => true, {
    operations,
    read: async () => { throw Error('UNUSED'); },
    status: async () => { throw Error('UNUSED'); },
    prepare: async (operation, candidate) => {
      prepared.push({ operation, candidate });
      return observation('observe', 'prepare', 'ok', 'ok', { data: { operation, candidate } });
    },
  }));
  const bearer = obs.issue({
    sessionId: 's1', speakerId: 'u1', permissionDomain: 'ops', audience: 'confidential',
    audiencePolicyId: 'internal-room', expiresAt: Date.now() + 60_000,
  }).token;
  const callMcp = mcpCaller(obs.url, bearer);
  const cap = await callMcp('observe_capabilities');
  expect(cap.data.http).toEqual([{ name: 'pub', paths: ['/ok'], maxStalenessSeconds: 60 }]);
  expect(cap.data).not.toHaveProperty('plans');
  const list = await fetch(obs.url + '/mcp', {
    method: 'POST', headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  });
  const names = (await list.json()).result.tools.map((tool: { name: string }) => tool.name);
  expect(names).toContain('prepare');
  expect(names.filter((name: string) => name.endsWith('_plan'))).toEqual([]);
  expect(cap.data).toMatchObject({ bindings: { ci: { read: 2 }, git: { read: 1 } }, adapterCount: 3, operationCount: 3 });
  expect(cap.data).not.toHaveProperty('adapters');
  expect(cap.data).not.toHaveProperty('operations');
  expect((await callMcp('observe_capabilities', { mode: 'summary' })).data).toEqual(cap.data);
  const detail = async (filters: object) => {
    const { data } = await callMcp('observe_capabilities', { ...filters });
    return { adapters: data.adapters.map((a: { adapterId: string }) => a.adapterId), operations: data.operations };
  };
  expect(await detail({ mode: 'detail' })).toEqual({ adapters: ['build', 'jobs', 'branch'], operations });
  expect(await detail({ binding: 'ci' })).toEqual({ adapters: ['build', 'jobs'], operations: operations.slice(0, 2) });
  expect(await detail({ resourceKey: 'one' })).toEqual({ adapters: ['build', 'branch'], operations: [operations[0], operations[2]] });
  expect(await detail({ adapterId: 'build' })).toEqual({ adapters: ['build'], operations });
  expect(await detail({ mode: 'summary', binding: 'ci', resourceKey: 'two' }))
    .toEqual({ adapters: ['jobs'], operations: [operations[1]] });
  expect(await detail({ resourceKey: 'private' })).toEqual({ adapters: [], operations: [] });
  expect(obs.capabilities('confidential', 'internal-room').operations).toEqual(operations);
  expect((await callMcp('observe_http', { source: 'sec', path: '/ok' })).status).toBe('unauthorized');
  const proposal = { operation: 'one.ci.build', candidate: { tag: 'v1' } };
  expect((await callMcp('prepare', proposal)).status).toBe('ok');
  expect(prepared).toEqual([proposal]);
});
