import { expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as runtime from '../../executor/index.ts';
import { GitLabClient, verifyReply, type Note } from '../../gitlab/src/index.ts';
import { scratch, trialLedger } from '../../executor/tests/delivery-fixture.ts';
import { upstream, using } from '../../executor/tests/fixture.ts';
import { digest } from '../../executor/seal.ts';
import { Colleague, type Partition } from '../colleague.ts';
import { createGitLabWebhookServer, webhook } from '../gitlab/index.ts';
import { gitlabAuthority } from '../gitlab/delivery.ts';
import { automation } from '../gitlab/automation.ts';
import { ensureGitLabConnection } from '../gitlab/connections.ts';
import type { PipelineEvent, PushEvent } from '../gitlab/events.ts';

const sha = 'a'.repeat(40);
const room: Partition = { channel: 'gitlab', permissionDomain: 'ops', projectId: 2, topic: 'issue/3',
  threadScope: 'timeline', internal: false, speakerId: '7', audience: 'internal' };
const issue = { object_kind: 'issue', project: { id: 2 }, user: { id: 7 }, object_attributes: { id: 3, iid: 3, action: 'open' } };
const pipeline: PipelineEvent = { object_kind: 'pipeline', project: { id: 2 },
  object_attributes: { id: 12, sha, status: 'success', ref: 'dev' } };
const push: PushEvent = { object_kind: 'push', project: { id: 2 }, after: sha, before: 'b'.repeat(40), ref: 'refs/heads/dev' };

function gitlab() {
  const timeline: Note[] = [], thread: Note[] = [], created: Record<string, unknown>[] = [];
  const client = new GitLabClient({ baseUrl: 'https://git.example', readToken: randomUUID(), collabToken: randomUUID(),
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      const id = Number(path.split('/').at(-1));
      const discussion = { id: 'confidential-thread', notes: thread, individual_note: false };
      const json = Response.json;
      if (init?.method === 'GET') {
        if (path.includes('/members/all/')) return json({ id, bot: false, access_level: 40, state: 'active' });
        if (path.endsWith('/projects/2')) return json({ id: 2, visibility: 'internal' });
        if (path.endsWith('/projects/1')) return json({ id: 1, visibility: 'private' });
        if (path.endsWith('/issues/3')) return json({ iid: 3, title: 'request', author: { id: 7 }, confidential: false });
        if (path.endsWith('/issues/9')) return json({ iid: 9, confidential: true });
        if (path.endsWith('/confidential-thread')) return json(discussion);
        if (path.endsWith('/notes')) return json(timeline);
        return json([...timeline, ...thread].find(n => n.id === id));
      }
      const payload = JSON.parse(String(init?.body));
      if (path.endsWith('/issues')) {
        expect(path).toContain('/projects/1/');
        created.push(payload);
        return json({ iid: 9, confidential: true, project_id: 1 });
      }
      const note = { body: payload.body, author: { id: 88 }, id: 10 + timeline.length + thread.length, system: false, internal: false };
      if (path.includes('/discussions')) {
        expect(path).toContain('/projects/1/issues/9/');
        if (init?.method === 'PUT') { thread[0].body = payload.body; return json(thread[0]); }
        thread.push(note);
        return json(discussion);
      }
      timeline.push(note);
      return json(note);
    } });
  const settings = { client, projectId: 1, allowedProjectIds: (id: number) => id === 2, botId: 88,
    permissionDomain: 'ops', secret: randomUUID(), signingKey: randomUUID(), cardKey: randomUUID(), receiptDir: scratch() };
  return { timeline, thread, created, settings };
}

// Fault injection at the store boundary. MySQL transactions and lease races are tested in relay.test.ts.
function relayFixture() {
  const watches: runtime.CaseWatch[] = [];
  const queue: object[] = [];
  const record = { caseId: 'case', sessionId: 'session-fixed', originProjectId: '2', originTopic: 'issue/3', threadScope: 'timeline',
    originChannel: 'gitlab', permissionDomain: 'ops', speakerId: '7', audience: 'internal', internal: false, watches };
  const repair = vi.fn(async () => ({ allowed: repair.mock.calls.length <= 4 }));
  const relay = {
    async ensureCase() { return record; }, async getCase() { return record; },
    async registerWatch(_: string, w: runtime.CaseWatch) { watches.push(w); return w.watchId; },
    async cancelWatch(caseId: string, watchId: string) {
      const i = watches.findIndex(w => w.watchId === watchId);
      if (caseId !== record.caseId || i < 0) return false;
      watches.splice(i, 1);
      return true;
    },
    async findCasesByWatch() { return [record]; },
    async satisfyWatch(_: string, watchId: string, input: object, others: string[] = []) {
      const index = watches.findIndex(w => w.watchId === watchId);
      if (index < 0) throw Error('WATCH_MISMATCH');
      watches.splice(index, 1);
      for (const id of others) watches.splice(watches.findIndex(w => w.watchId === id), 1);
      queue.push({ ...input, caseId: 'case', dshMessageId: randomUUID() });
    },
    async claimNextWakeup() { return queue.shift(); }, async markWakeupAdmitted() { return true; },
    async settleWakeup() { return true; }, recordRepairAttempt: repair,
  } as unknown as runtime.RelayStore;
  return { relay, watches, repair, record };
}

it('closes the pre-watch race, drops the Lab at turn end and resumes the same session on a SHA match', async () => {
  const { relay, watches } = relayFixture();
  const { settings, timeline } = gitlab();
  const close = vi.fn(async () => undefined);
  const sessions: string[] = [];
  const live = vi.fn(async () => ({ terminal: live.mock.calls.length === 1, summary: 'success', data: { status: 'success' } }));
  vi.spyOn(runtime, 'openLab').mockImplementation(async config => {
    sessions.push(config.sessionId!);
    return { sessionId: config.sessionId, close, expiresAt: Date.now() + 60000, clean: (v: string) => v,
      async run(input: string) {
        if (input === 'first' || input === 'second') {
          const r = await config.watchTools!.registerWatch({ kind: 'adapter', adapterId: 'gitlab.pipeline', binding: 'gitlab', targetId: 'other', targetSha: sha });
          return { finishReason: 'completed', finalResponse: r.summary };
        }
        return { finishReason: 'completed', finalResponse: 'resumed' };
      } } as unknown as Awaited<ReturnType<typeof runtime.openLab>>;
  });
  const brain = using(new Colleague({ apiKey: 'unused', memoryDir: scratch() }, undefined, relay, live));
  expect(await brain.ask(room, 'first', async () => true)).toBe('目标已处于终态，无需挂起等待');
  expect(watches).toHaveLength(0);
  expect(close).not.toHaveBeenCalled();
  await brain.ask(room, 'second', async () => true);
  expect(close).toHaveBeenCalledOnce();
  expect(watches).toHaveLength(1);
  const handle = webhook({ ...settings, relay, brain });
  expect(await handle({ ...pipeline, project: { id: 1 } })).toBe(204);
  expect(await handle({ ...pipeline, object_attributes: { ...pipeline.object_attributes, sha: 'f'.repeat(40) } })).toBe(204);
  expect(watches).toHaveLength(1);
  expect(await handle(pipeline)).toBe(204);
  expect(await handle(pipeline)).toBe(204);
  expect(watches).toHaveLength(0);
  expect(sessions).toEqual(['session-fixed', 'session-fixed']);
  expect(timeline).toHaveLength(1);
  expect(verifyReply(timeline[0].body, settings.signingKey)?.phase).toBe('sealed');
});

it('exposes register_watch only with a handler on the native MCP transport', async () => {
  const registerWatch = vi.fn(async () => ({ status: 'ok' as const, source: 'watch', connector: 'observe' as const,
    observedAt: new Date().toISOString(), coverage: 'watch', truncated: false, summary: 'waiting' }));
  for (const enabled of [false, true]) {
    const mcp = using(await runtime.createObserve({}, async () => true, undefined, enabled ? { registerWatch } : undefined));
    const { token } = mcp.issue({ sessionId: 'session', audience: 'internal', permissionDomain: 'ops', speakerId: '7',
      expiresAt: Date.now() + 30000 });
    const call = async (method: string, params: object) => (await fetch(mcp.url + '/mcp', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
    const list = await call('tools/list', {});
    expect(list.result.tools.some((t: { name: string }) => t.name === 'register_watch')).toBe(enabled);
    expect(list.result.tools.map((t: { name: string }) => t.name)).not.toContain('list_watches');
    expect(list.result.tools.map((t: { name: string }) => t.name)).not.toContain('cancel_watch');
    if (enabled) await call('tools/call', { name: 'register_watch', arguments: { kind: 'timer', targetId: 'retry' } });
  }
  expect(registerWatch).toHaveBeenCalledExactlyOnceWith({ kind: 'timer', targetId: 'retry' });
});

it('lists and cancels only active watches of the authorized case through MCP', async () => {
  const { relay, record, watches } = relayFixture();
  const get = vi.spyOn(relay, 'getCase');
  const cancel = vi.spyOn(relay, 'cancelWatch');
  const register = vi.spyOn(relay, 'registerWatch');
  let allowed = true;
  vi.spyOn(runtime, 'openLab').mockImplementation(async config => ({
    close: async () => {}, expiresAt: Date.now() + 60000, clean: (v: string) => v,
    async run() {
      const mcp = using(await runtime.createObserve({}, async () => true, undefined, config.watchTools));
      const { token } = mcp.issue({ sessionId: record.sessionId, audience: room.audience, permissionDomain: room.permissionDomain,
        speakerId: room.speakerId, expiresAt: Date.now() + 30000 });
      const call = async (name: string, args = {}) => {
        const response = await fetch(mcp.url + '/mcp', { method: 'POST',
          headers: { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
        return JSON.parse((await response.json()).result.content[0].text);
      };
      const result = await call('register_watch', { kind: 'timer', targetId: 'retry', input: { private: true }, expected: { ok: true } });
      const { watchId, createdAt, timeoutAt } = watches[0];
      expect(result.data).toEqual({ watchId });
      expect(register).toHaveBeenCalledWith(record.caseId, expect.objectContaining({ watchId }));
      expect((await call('list_watches')).data).toEqual([{ watchId, kind: 'timer', projectId: room.projectId,
        targetId: 'retry', createdAt, timeoutAt }]);
      expect(get).toHaveBeenCalledExactlyOnceWith(record.caseId);
      expect((await call('cancel_watch', { watchId: token })).status).toBe('unauthorized');
      expect(cancel).not.toHaveBeenCalled();
      expect(await call('cancel_watch', { watchId: 'foreign' })).toMatchObject({ status: 'unavailable', data: { canceled: false } });
      expect(cancel).toHaveBeenCalledExactlyOnceWith(record.caseId, 'foreign');
      expect(watches).toHaveLength(1);
      allowed = false;
      expect((await call('list_watches')).status).toBe('unauthorized');
      expect((await call('cancel_watch', { watchId })).status).toBe('unauthorized');
      expect(get).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      allowed = true;
      expect(await call('cancel_watch', { watchId })).toMatchObject({ status: 'ok', data: { watchId, canceled: true } });
      expect(cancel).toHaveBeenLastCalledWith(record.caseId, watchId);
      expect((await call('list_watches')).data).toEqual([]);
      return { finishReason: 'completed', finalResponse: 'done' };
    },
  } as unknown as Awaited<ReturnType<typeof runtime.openLab>>));
  const brain = using(new Colleague({ apiKey: 'unused' }, undefined, relay));
  expect(await brain.ask(room, 'manage', async () => allowed)).toBe('done');
});

it('checks the newest matching pipeline for the requested ref and SHA even when success was expected', async () => {
  const preset = (file: string) => readFileSync(new URL('../../examples/hub-presets/adapters/gitlab/' + file, import.meta.url), 'utf8');
  const adapter = runtime.loadAdapterModule(preset('pipelines.mjs'), { 'adapter.mjs': preset('adapter.mjs') });
  const { meta: manifest } = adapter;
  const resourceSlots = { projectId: room.projectId };
  const connections = ensureGitLabConnection(new Map(), { GITLAB_BASE_URL: 'https://git.example',
    GITLAB_READ_TOKEN: randomUUID(), GITLAB_WRITE_TOKEN: randomUUID(), GITLAB_WEBHOOK_SECRET: randomUUID() });
  const ref = 'topic';
  let status = 'running';
  const requests: URL[] = [];
  connections.get(manifest.binding)!.fetch = async url => {
    requests.push(new URL(String(url)));
    return Response.json([{ id: 9, ref, sha: 'b'.repeat(40), status: 'failed' },
      { id: 8, ref: 'another', sha, status: 'success' }, { id: 1, sha, ref, status: 'failed' }, { id: 2, sha, ref, status }]);
  };
  const observer = new runtime.AdapterObserver({ connections, secrets: new runtime.EphemeralSecretStore() });
  const watch = (input: object) => observer.evaluateWatch(adapter, resourceSlots, input, room.audience,
    { status: 'success' });
  const registerWatch = vi.fn(async () => ({ status: 'ok' as const, source: 'watch', connector: 'observe' as const,
    observedAt: new Date().toISOString(), coverage: 'watch', truncated: false, summary: 'waiting' }));
  const mcp = using(await runtime.createObserve({ connections, adapters: [
    { key: 'repo', adapterId: manifest.id, adapter, resourceSlots, level: room.audience },
  ] }, async () => true, undefined, { registerWatch }));
  const { token } = mcp.issue({ sessionId: 'session', audience: room.audience, permissionDomain: room.permissionDomain,
    speakerId: room.speakerId, expiresAt: Date.now() + 30000 });
  const args = { kind: 'adapter', adapterId: manifest.id, targetId: ref, targetSha: sha, input: { ref }, expected: { status: 'success' } };
  await fetch(mcp.url + '/mcp', { method: 'POST',
    headers: { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'register_watch', arguments: args } }) });
  const input = { ref, sha };
  expect(registerWatch).toHaveBeenCalledExactlyOnceWith({ ...args, input, resourceKey: 'repo', binding: manifest.binding });
  expect(await watch(input)).toMatchObject({ terminal: false });
  expect(requests[0].searchParams.get('sha')).toBe(sha);
  expect(await watch({ ...input, ref: 'missing' })).toMatchObject({ terminal: false });
  for (status of ['failed', 'canceled']) expect(await watch(input)).toMatchObject({ terminal: true, state: 'rejected' });
  status = 'success';
  expect(await watch(input)).toMatchObject({ terminal: true, state: 'applied' });
});

it('coalesces matching pipeline watches without consuming a second turn or accepting a stale SHA', async () => {
  const { settings } = gitlab();
  const { relay, repair, watches } = relayFixture();
  const ask = vi.fn(async () => 'ok');
  const handle = webhook({ ...settings, relay, brain: { ask } as unknown as Colleague });
  for (const [watchId, targetId, targetSha] of [['one', 'dev'], ['two', '12'], ['three', 'dev', 'b'.repeat(40)]]) {
    watches.push({ watchId, targetId, targetSha, projectId: 2, kind: 'adapter', adapterId: 'gitlab.pipeline', binding: 'gitlab',
      createdAt: new Date().toISOString(), timeoutAt: new Date().toISOString() });
  }
  const failed = { ...pipeline, object_attributes: { ...pipeline.object_attributes, status: 'failed' } };
  expect(await handle(failed)).toBe(204);
  expect(await handle(failed)).toBe(204);
  expect(watches.map(w => w.watchId)).toEqual(['three']);
  expect(ask).toHaveBeenCalledOnce();
  expect(repair).toHaveBeenCalledOnce();
});

it('admits four repair turns, then seals the cause without starting a fifth Lab', async () => {
  const { settings, timeline } = gitlab();
  const { relay, watches, repair } = relayFixture();
  const ask = vi.fn(async () => 'investigating');
  const handle = webhook({ ...settings, relay, brain: { ask } as unknown as Colleague,
    onPipelineEvent: () => 'unit test failed at line 17' });
  for (let i = 1; i <= 5; i++) {
    watches.push({ watchId: String(i), kind: 'adapter', adapterId: 'gitlab.pipeline', binding: 'gitlab', projectId: 2, targetId: 'dev',
      createdAt: new Date().toISOString(), timeoutAt: new Date().toISOString() });
    expect(await handle({ ...pipeline, object_attributes: { ...pipeline.object_attributes, status: 'failed', id: i } })).toBe(204);
  }
  expect(repair).toHaveBeenCalledTimes(5);
  expect(ask).toHaveBeenCalledTimes(4);
  expect(timeline.at(-1)?.body).toContain('unit test failed at line 17');
  expect(verifyReply(timeline.at(-1)!.body, settings.signingKey)?.status).toBe('blocked');
});

it('accepts both webhook paths for hub and active projects and forwards push events as thin wakeups without imperative promotion', async () => {
  const { settings } = gitlab();
  const { relay, record } = relayFixture();
  const enqueued: unknown[] = [];
  (relay as unknown as { enqueueWakeup: (w: unknown) => Promise<void> }).enqueueWakeup = async (w: unknown) => {
    enqueued.push(w);
  };
  const hooks = automation({
    ...settings,
    relay,
    baseUrl: 'https://git.example',
    readToken: randomUUID(),
    currentProjects: () => [{
      id: 'svc',
      repositories: { app: { projectId: 2, defaultBranch: 'main' } },
      resources: {},
      environments: {},
      httpSources: [],
      owners: { project: ['4'] },
      promotion: { repository: 'app', mergeOperation: 'svc.app.promote', sourceBranch: 'dev', targetBranch: 'main', autoMerge: true },
    }],
  });
  const onWebhookWakeup = vi.fn(async () => undefined);
  const server = using(await createGitLabWebhookServer({
    ...settings, ...hooks, relay, onWebhookWakeup, brain: { ask: async () => 'ok' } as unknown as Colleague,
  }));
  expect(await (await fetch(server.url + '/healthz')).json()).toEqual({ ok: true });
  const post = async (data: unknown, path = '/webhooks/gitlab') => (await fetch(server.url + path,
    { method: 'POST', headers: { 'x-gitlab-token': settings.secret }, body: JSON.stringify(data) })).status;
  expect(await post({ ...issue, project: { id: 1 } }, '/webhook')).toBe(204);
  expect(await post(issue)).toBe(204);
  expect(await post({ ...issue, project: { id: 3 } })).toBe(409);
  expect(await post({ ...push, after: '0'.repeat(40) })).toBe(204);
  expect(enqueued).toHaveLength(0);
  expect(await post(push)).toBe(204);
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]).toMatchObject({
    caseId: record.caseId,
    kind: 'WEBHOOK',
    payload: expect.objectContaining({ eventKind: 'push', projectId: 2, branch: 'dev', sha }),
  });
});

it('admits policy wakeups before settling and forwards watch pipeline matches without imperative auto-merge', async () => {
  const { relay, watches, record } = relayFixture();
  Object.assign(record, { originChannel: 'policy', originTopic: 'push/' + sha });
  const { settings } = gitlab();
  const admitted = vi.fn(async () => undefined);
  const settled = vi.fn(async () => undefined);
  relay.markWakeupAdmitted = admitted;
  relay.settleWakeup = settled;
  const onPushEvent = vi.fn(async () => 'forwarded');
  const ask = vi.fn();
  watches.push({
    watchId: 'pw1', kind: 'adapter', binding: 'gitlab', projectId: 2, targetId: 'dev', targetSha: sha,
    createdAt: new Date().toISOString(), timeoutAt: new Date(Date.now() + 60_000).toISOString(),
    metadata: { push },
  });
  const handle = webhook({ ...settings, relay, onPushEvent, brain: { ask } as unknown as Colleague });
  expect(await handle(pipeline)).toBe(204);
  expect(admitted).toHaveBeenCalledOnce();
  expect(settled).toHaveBeenCalledOnce();
  expect(onPushEvent).toHaveBeenCalledExactlyOnceWith(push);
  expect(ask).not.toHaveBeenCalled();
  expect(watches).toHaveLength(0);
});

it('keeps the complete approval, two votes and receipt in the confidential hub issue', async () => {
  const { settings, thread, timeline, created } = gitlab();
  const { ledger, grants } = trialLedger();
  let request = '', code = '';
  const executor = new runtime.Executor(new runtime.Seals(scratch(), randomUUID()), ledger, { assertNotHeld: async () => 0 },
    [{ origin: 'api', policy: { target: 'private-node', level: 'confidential', operation: 'change', project: '2', domain: 'ops',
      resourceScope: 'scope', budgetKey: 'key', approvers: ['gitlab:7', 'gitlab:8'], minApprovers: 2, unknowns: 'effect',
      ttlSeconds: 600, action: { kind: 'adapter', binding: 'nodes', carrier: 'http', effect: 'write',
        adapterId: 'rotate', resourceType: 'node', resourceSlots: { node: 'private-node' }, adapterDigest: digest('rotate'),
        inputSchema: {}, units: 1 } },
    endpoint: { plan: async () => ({ payload: {}, units: 1, impact: 'Rotate private-node' }), read: async () => ({ contract: 'detent-cas-v1', version: sha, state: {}, stop: '暂停', stopVerified: true }),
      send: async r => { request = digest(r); }, lookup: async effectId => ({ effectId, requestDigest: request,
        result: 'applied', applied: 1 }), healthy: async () => true } }], gitlabAuthority(settings));
  const brain = { executor, async ask(p: Partition, _: string, __: unknown, ref: (id: string) => void) {
    code = (await executor.prepare(p, 'change', {})).id;
    ref(code);
    return 'private-node ' + code;
  } } as unknown as Colleague;
  const handle = webhook({ ...settings, brain });
  expect(await handle(issue)).toBe(204);
  expect(created).toMatchObject([{ confidential: true }]);
  expect(timeline.map(n => n.body)).toEqual(['另有仅限授权成员可见的进展未在此展开。']);
  expect(thread[0].body).toContain('private-node');
  expect(thread[0].body).toContain(code);
  expect(executor.thread(code).approvalLocation).toEqual({ projectId: 1, topic: { kind: 'issue', iid: 9 } });
  const vote = async (speaker: number) => {
    const at = new Date().toISOString(), id = 40 + thread.length;
    thread.push({ id, body: '同意 ' + code, author: { id: speaker }, internal: false, system: false, created_at: at, updated_at: at });
    return handle({ object_kind: 'note', project: { id: 1 }, user: { id: speaker }, issue: { iid: 9 },
      object_attributes: { id, noteable_type: 'Issue', type: 'DiscussionNote', discussion_id: 'confidential-thread' } });
  };
  expect(await vote(7)).toBe(204);
  expect(thread[0].body).toContain('已有 1 人同意，还差 1 位独立审批人。');
  expect(verifyReply(thread[0].body, settings.signingKey)?.status).toBe('waiting_approval');
  expect(await vote(7)).toBe(409);
  expect(grants).toHaveLength(0);
  expect(await vote(8)).toBe(204);
  expect(grants).toHaveLength(1);
  expect(verifyReply(thread[0].body, settings.signingKey)?.status).toBe('done');
  expect(timeline).toHaveLength(1);
});

it('revokes the first Lab and recovers its native DSH history from disk across a watch boundary', async () => {
  const { relay, watches } = relayFixture();
  const marker = randomUUID();
  let first = true;
  const model = await upstream(() => {
    if (!first) return 'ok';
    first = false;
    return { name: 'mcp__observe__register_watch', input: { kind: 'adapter', adapterId: 'gitlab.pipeline', binding: 'gitlab', targetId: '12' } };
  });
  const open = runtime.openLab;
  const labs: Awaited<ReturnType<typeof open>>[] = [];
  vi.spyOn(runtime, 'openLab').mockImplementation(async (...args) => {
    const lab = await open(...args);
    labs.push(lab);
    return lab;
  });
  const config = { ...model.config, memoryDir: scratch() };
  const firstBrain = using(new Colleague(config, undefined, relay));
  await firstBrain.ask(room, marker, async () => true);
  expect(watches).toHaveLength(1);
  expect(existsSync(labs[0].workspace)).toBe(false);
  const next = using(new Colleague(config, undefined, relay));
  const { settings } = gitlab();
  const ask = vi.spyOn(next, 'ask');
  expect(await webhook({ ...settings, relay, brain: next })(pipeline)).toBe(204);
  expect(ask).toHaveBeenCalledOnce();
  await ask.mock.results[0].value;
  expect(labs.map(l => l.sessionId)).toEqual(['session-fixed', 'session-fixed']);
  expect(labs[0].workspace).not.toEqual(labs[1].workspace);
  expect(JSON.stringify(model.requests.at(-1)?.messages)).toContain(marker);
  expect(model.failures).toEqual([]);
});

it('loads JSON and YAML grants without replacing a mounted connection or accepting duplicate bindings', async () => {
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { loadConnections } = await import('../config.ts');
  const { ensureGitLabConnection } = await import('../gitlab/connections.ts');
  const env = { GITLAB_BASE_URL: 'https://example.org/api/v4/', GITLAB_READ_TOKEN: randomUUID(),
    GITLAB_WRITE_TOKEN: randomUUID(), GITLAB_WEBHOOK_TOKEN: randomUUID() };
  const connections = ensureGitLabConnection(loadConnections({}), env);
  const mounted = connections.get('gitlab')!;
  expect(mounted.envelope).toMatchObject({ carrier: 'http', origin: 'https://example.org/api/v4' });
  expect(mounted.allSecrets).toEqual([env.GITLAB_READ_TOKEN, env.GITLAB_WRITE_TOKEN, env.GITLAB_WEBHOOK_TOKEN]);
  expect(mounted.secrets.webhookSecret).toBe(env.GITLAB_WEBHOOK_TOKEN);
  if (mounted.envelope.carrier !== 'http') throw Error('EXPECTED_HTTP_CONNECTION');
  expect(mounted.envelope.operations.map(op => op.id)).toEqual(expect.arrayContaining([
    'project', 'hooks', 'merge_request', 'pipeline_jobs', 'job_trace', 'archive', 'merge_mr', 'update_hook',
  ]));
  const raw = JSON.stringify([mounted.envelope]);
  expect(loadConnections({ DETENT_CONNECTIONS: raw, ...env }).get('gitlab')).toEqual(mounted);
  expect(() => loadConnections({ DETENT_CONNECTIONS: JSON.stringify([mounted.envelope, mounted.envelope]) }))
    .toThrow('DUPLICATE_CONNECTION');
  const file = join(scratch(), 'connections.yaml');
  writeFileSync(file, '- binding: gitlab\n  carrier: http\n  origin: https://other.example\n  operations:\n' +
    '    - { id: status, resourceType: project, method: GET, effect: read, pathTemplate: /status }\n');
  const configured = loadConnections({ DETENT_CONNECTIONS_FILE: file });
  expect(ensureGitLabConnection(configured, env).get('gitlab')?.envelope).toMatchObject({ origin: 'https://other.example' });
});

it('checks bound adapters before polling, isolates timer wakes and reads only the matching pipeline or MR', async () => {
  const evaluateAdapterWatch = vi.fn(async () => ({ terminal: true, summary: 'done' }));
  const readToken = randomUUID();
  const send = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('PRIVATE-TOKEN')).toBe(readToken);
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/merge_requests/12')) return Response.json({ sha, state: 'merged' });
    if (path.endsWith('/pipelines/12')) return Response.json(pipeline.object_attributes);
    if (path.endsWith('/jobs')) return Response.json([{ id: 15, name: readToken, status: 'failed', failure_reason: 'exit' }]);
    if (path.endsWith('/jobs/15/trace')) return new Response(readToken + '\nend');
    throw Error('UNEXPECTED_READ');
  });
  const hooks = automation({ baseUrl: 'https://example.org', botId: 1, permissionDomain: 'ops', currentProjects: () => [],
    readToken, evaluateAdapterWatch, send });
  const watch = { kind: 'adapter', watchId: 'a', adapterId: 'gitlab.pipeline', projectId: 2, targetId: '12', targetSha: sha,
    createdAt: new Date(0).toISOString(), timeoutAt: new Date(1).toISOString() } as const;
  expect((await hooks.checkLiveWatch({ ...watch, kind: 'timer' })).terminal).toBe(true);
  expect(await hooks.checkLiveWatch({ ...watch, resourceKey: 'one' })).toEqual({ terminal: true, summary: 'done' });
  expect(evaluateAdapterWatch).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  expect((await hooks.checkLiveWatch({ ...watch, targetSha: 'c'.repeat(40) })).terminal).toBe(false);
  expect(await hooks.checkLiveWatch(watch)).toMatchObject({ terminal: true, data: pipeline });
  expect((await hooks.checkLiveWatch({ ...watch, adapterId: 'gitlab.mr' })).terminal).toBe(true);
  const cause = await hooks.onPipelineEvent({ ...pipeline, object_attributes: { ...pipeline.object_attributes, status: 'failed' } });
  expect(cause).toContain('exit');
  expect(cause).toContain('end');
  expect(cause).not.toContain(readToken);
  expect(send).toHaveBeenCalledTimes(5);
});
