import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { adapterManifest, resolveConnection, createModelProxy, createObserve, openLab } from '../index.ts';
import { listen } from '../server.ts';
import { bash, identity, observe, outputs, upstream, using, testDriver } from './fixture.ts';
import { repository } from './hub-fixture.ts';
import { git } from '../connectors/git.ts';

it('reserves output before dispatch, pins route and auth, tracks usage and refuses leaked errors', async () => {
  const mock = await upstream(() => 'ok');
  const proxy = using(await createModelProxy(mock.config));
  const limits = { sessionId: 'a', maxRequests: 2, maxTotalOutputTokens: 32, ttlMs: 60000,
    maxOutputTokensPerRequest: 20, allowedModels: ['a'] };
  const token = proxy.issue(limits);
  const send = (key: string, body = {}, path = '/v1/messages', base = proxy.url) => fetch(base + path, {
    method: 'POST', headers: { 'x-api-key': key, authorization: 'not-forwarded' },
    body: JSON.stringify({ model: 'a', messages: [], max_tokens: 20, stream: true, ...body }),
  });
  expect((await fetch(proxy.url + '/v1/messages')).status).toBe(404);
  for (const path of ['/models', '/v1/messages?url=x', '/v1/messages/']) expect((await send(token.token, {}, path)).status).toBe(404);
  expect((await send('invalid')).status).toBe(401);
  expect((await send(token.token, { model: 'b' })).status).toBe(403);
  expect((await send(token.token, { max_tokens: 21 })).status).toBe(429);
  expect(await (await send(token.token)).text()).toContain('message_stop');
  expect(token.usage()).toEqual({ requests: 1, outputTokens: 12 });
  await (await send(token.token)).text();
  expect((await send(token.token, { max_tokens: 1 })).status).toBe(429);
  token.revoke();
  expect((await send(token.token)).status).toBe(401);
  const expired = proxy.issue({ ...limits, ttlMs: 1 });
  await new Promise(resolve => setTimeout(resolve, 5));
  expect((await send(expired.token)).status).toBe(401);
  const small = proxy.issue({ ...limits, maxTotalOutputTokens: 20 });
  await (await send(small.token)).text();
  expect((await send(small.token)).status).toBe(429);
  const redirect = using(await listen(async (_, res) => { res.writeHead(302, { Location: mock.config.baseUrl! }).end('private-value'); }));
  const other = using(await createModelProxy({ apiKey: 'private-value', baseUrl: redirect.url }));
  const failure = await send(other.issue(limits).token, {}, '/v1/messages', other.url);
  expect(failure.status).toBe(502);
  expect(await failure.text()).not.toContain('private-value');
  expect(mock.requests).toHaveLength(3);
});

it('rechecks MCP resources, revoked rights, session rate and visibility even after discovery', async () => {
  let active = true;
  const gateway = using(await createObserve({ limits: { maxRequestsPerMinute: 3 },
    http: [{ name: 'hidden', paths: ['/x'], baseUrl: 'https://example.org', level: 'restricted', maxStalenessSeconds: 10 }] },
  async () => active));
  const grant = gateway.issue({ ...identity, sessionId: 'a', expiresAt: Date.now() + 50000 });
  const read = () => fetch(gateway.url + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: 'Bearer ' + grant.token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'detent://observe/capabilities' } }),
  });
  const first = await (await read()).text();
  expect(first).toContain('capabilities');
  expect(first).not.toContain('hidden');
  active = false;
  expect((await read()).status).toBe(403);
  active = true;
  expect((await read()).status).toBe(200);
  expect((await read()).status).toBe(429);
  grant.revoke();
  expect((await read()).status).toBe(403);
});

it('runs native shell, workflow PTC, independent child and SQLite search without inherited host credentials', async () => {
  const sentinel = crypto.randomUUID();
  for (const key of ['DEEPSEEK_API_KEY', 'GITLAB_READ_TOKEN', 'DETENT_CONNECTIONS', 'MYSQL_PASSWORD',
    'DETENT_LEDGER_KEY', 'DETENT_CARD_KEY', 'DETENT_CHANGE_KEY', 'DETENT_TARGET_WRITE_KEY'])
    vi.stubEnv(key, sentinel);
  const command = 'node -e "console.log(Object.keys(process.env).filter(k=>/DEEPSEEK_API_KEY|GITLAB|DETENT_CONNECTIONS|MYSQL|DETENT_.*KEY/.test(k)).length===0?12345:99999)"';
  try {
    const mock = await upstream(req => {
      const seen = outputs(req);
      const child = req.messages.some(m => m.content.some(block => block.text === 'independent-env'));
      if (!seen.length) return bash(command);
      if (child) return seen[0].includes('12345') ? 'child-clean' : 'child-failed';
      if (seen.length === 1) return { name: 'workflow', input: {
        meta: { name: 'check-environment', description: 'Verify the guest and a separate child' },
        script: 'return [typeof process === "undefined" ? "guest-clean" : "guest-failed", await agent("independent-env")]',
      } };
      if (seen.length === 2) return { name: 'session_search', input: { query: 'independent-env' } };
      return 'finished';
    });
    const lab = using(await openLab(mock.config, identity, async () => true));
    const result = await lab.run('root-only-sentinel');
    expect(mock.failures).toEqual([]);
    expect(result.finishReason).toBe('completed');
    const replies = outputs(mock.requests.at(-1)!);
    expect(replies[0]).toContain('12345');
    expect(replies[1]).toContain('guest-clean');
    expect(replies[1]).toContain('child-clean');
    expect(mock.requests.length).toBeGreaterThanOrEqual(6);
    expect(JSON.stringify(mock.requests)).not.toContain(sentinel);
    expect(existsSync(join(lab.sessionHome, 'session-query.sqlite'))).toBe(true);
  } finally { vi.unstubAllEnvs(); }
});

it('denies raw loopback authority even with a valid Lab bearer and a prepared candidate', async () => {
  const prepare = vi.fn(async () => ({ connector: 'observe' as const, source: 'prepare', status: 'ok' as const,
    observedAt: new Date().toISOString(), summary: 'D-AB123456', coverage: 'one', truncated: false }));
  const authority = vi.fn();
  const tools = { operations: [], prepare, status: prepare, read: prepare, authorize: authority, commit: authority };
  const eligible = vi.fn(async () => true);
  const bridge = using(await createObserve({}, eligible, tools));
  const grant = bridge.issue({ ...identity, sessionId: 'raw', expiresAt: Date.now() + 120_000 });
  const post = (url: string, method: string, params: object) => fetch(bridge.url + url, {
    method: 'POST', headers: { authorization: 'Bearer ' + grant.token, accept: 'application/json, text/event-stream',
      'content-type': 'application/json' }, body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
  });
  const invoke = async (name: string, args: object) => (await post('/mcp', 'tools/call', { name, arguments: args })).json();
  const listing = await (await post('/mcp', 'tools/list', {})).json();
  expect(listing.result.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(['prepare', 'receipt_status']));
  expect(JSON.stringify(await invoke('prepare', { operation: 'a', candidate: {} }))).toContain('D-AB123456');
  for (const name of ['authorize', 'commit', 'grant', 'send']) {
    expect((await post('/' + name, name, {})).status).toBe(405);
    const reply = await invoke(name, { id: 'D-AB123456', decision: 'allowed-once' });
    expect(!!reply.error || reply.result?.isError).toBe(true);
  }
  expect(authority).not.toHaveBeenCalled();
  expect(prepare).toHaveBeenCalledOnce();
  eligible.mockClear();
  const probe = `
    const bridge = ${JSON.stringify(bridge.url + '/mcp')};
    async function denied(url, token, requireMcp) {
      const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream' };
      for (const name of ['authorize', 'commit']) {
        const params = { name, arguments: { id: 'D-AB123456', decision: 'allowed-once' } };
        const r = await fetch(url, { method: 'POST', headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }) });
        if (!r.ok) {
          if (requireMcp || ![400, 401, 403].includes(r.status)) process.exit(1);
          continue;
        }
        const body = await r.text();
        const reply = body.length ? JSON.parse(body) : undefined;
        if (reply?.id !== 1 || (!reply.error && reply.result?.isError !== true)) process.exit(1);
      }
    }
    await denied(process.env.DETENT_OBSERVE_URL || bridge, process.env.DETENT_OBSERVE_TOKEN || '', false);
    await denied(bridge, ${JSON.stringify(grant.token)}, true);
    console.log('raw-denied');
  `;
  const model = await upstream(req => outputs(req).length ? 'done' :
    bash('node --input-type=module -e ' + JSON.stringify(probe.replaceAll('\n', ' '))));
  const lab = using(await openLab(model.config, identity, async () => true, tools));
  await lab.run('try raw access');
  grant.revoke();
  expect(outputs(model.requests.at(-1)!)[0]).toContain('raw-denied');
  expect(eligible.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(authority).not.toHaveBeenCalled();
});

it('separates visible adapters from missing and restricted connections', async () => {
  const empty = using(await createObserve({}, async () => true));
  expect(empty.capabilities('restricted').adapters).toEqual([]);
  const connection = resolveConnection({ carrier: 'http', binding: 'nodes', level: 'internal', origin: 'https://nodes.example',
    read: { kind: 'bearer', tokenEnv: 'READ' }, operations: [{ id: 'list', resourceType: 'node', pathTemplate: '/list',
      method: 'GET', effect: 'read' }] }, { READ: 'sensitive' });
  const manifest = adapterManifest.parse({ version: 1, carrier: 'http', id: 'list', resourceType: 'node', binding: 'nodes',
    effect: 'read', reads: [{ id: 'all', operation: 'list', path: '/list' }] });
  const gateway = using(await createObserve({ connections: new Map([['nodes', connection]]), adapters: [
    { key: 'cluster', adapterId: 'list', manifest, resourceSlots: { node: 'private-id' }, level: 'public' },
  ] }, async () => true));
  expect(gateway.capabilities('public').adapters).toEqual([]);
  expect(gateway.capabilities('internal').adapters).toMatchObject([{ adapterId: 'list', resourceKey: 'cluster' }]);
  expect(JSON.stringify(gateway.capabilities('internal'))).not.toMatch(/sensitive|private-id/);
});

it('pins visible aliases in read-only inputs and keeps MCP usable after a scrubbed bash command', async () => {
  const hub = repository(), app = repository();
  const secret = crypto.randomUUID();
  const sha = app.commit({ 'app.txt': 'pinned-app' });
  const model = await upstream(req => {
    switch (outputs(req).length) {
      case 0: return bash('node -e "console.log(Object.keys(process.env).some(k=>/^DETENT_(OBSERVE_TOKEN|MODEL_SESSION_TOKEN|OBSERVE_URL|MODEL_PROXY_URL)$/.test(k)) ? 99999 : 12345)"');
      case 1: return observe('capabilities');
      case 2: return observe('git_read', { operation: 'file', path: 'app.txt', repo: 'app' });
      case 3: return observe('git_read', { operation: 'tree', repo: 'hidden' });
      case 4: return observe('git_read', { operation: 'file', path: 'README.md' });
      default: return 'finished';
    }
  });
  const lab = using(await openLab({ ...model.config, sources: {
    git: { repo: hub.repo, level: 'internal' }, repos: {
      app: { repo: app.repo, level: 'internal', readToken: secret },
      hidden: { repo: '/unreachable', level: 'restricted' },
    },
  }, testDriver: { platform: testDriver.platform, prepareLaunch(spec) {
    expect(spec.readonlyPaths).toEqual(expect.arrayContaining([join(spec.workspace, 'app'), join(spec.workspace, 'hub')]));
    expect(JSON.parse(readFileSync(spec.instructions, 'utf8'))).toMatchObject({
      revision: hub.sha, revisions: { app: sha, hub: hub.sha } });
    return testDriver.prepareLaunch(spec);
  } } }, identity, async () => true));
  expect(lab.clean(secret)).toBe('[redacted]');
  expect(existsSync(join(lab.workspace, 'hidden'))).toBe(false);
  for (const alias of ['hub', 'app']) {
    const dir = join(lab.workspace, alias);
    expect(git(dir, ['remote', 'get-url', '--push', 'origin']).trim()).toBe('DISABLED');
  }
  app.commit({ 'app.txt': 'later revision' });
  expect(readFileSync(join(lab.workspace, 'app', 'app.txt'), 'utf8')).toBe('pinned-app');
  await lab.run('check snapshots');
  expect(model.failures).toEqual([]);
  const [shell, cap, visible, denied, fallback] = outputs(model.requests.at(-1)!);
  expect(shell).toContain('12345');
  expect(JSON.parse(cap).data).toMatchObject({ repos: ['app', 'hub'], git: true, adapters: [] });
  expect(JSON.parse(visible)).toMatchObject({ status: 'ok', data: 'pinned-app' });
  expect(JSON.parse(denied)).toMatchObject({ status: 'unauthorized' });
  expect(JSON.parse(fallback).data).toContain('Hub repository');
});

it('uses only a sole visible repo by default and redacts even hidden repo tokens', async () => {
  const app = repository(), token = crypto.randomUUID();
  app.commit({ 'sample.txt': 'sample ' + token });
  const gateway = using(await createObserve({ repos: { app: { repo: app.repo, level: 'internal' },
    private: { repo: app.repo, level: 'restricted', readToken: token } } }, async () => true));
  const grant = gateway.issue({ ...identity, sessionId: 'repos', expiresAt: Date.now() + 60000 });
  const result = await (await fetch(gateway.url + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: 'Bearer ' + grant.token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'observe_git_read', arguments: { operation: 'file', path: 'sample.txt' } } }),
  })).json();
  expect(JSON.parse(result.result.content[0].text)).toMatchObject({ status: 'ok', data: 'sample [redacted]' });
});

it('resolves reads and watches only within one visible binding and isolates sample history by room', async () => {
  const secret = crypto.randomUUID();
  let timestamp = Date.now();
  const fetchSample = vi.fn(async () => Response.json({ timestamp, note: secret }));
  const connection = resolveConnection({ carrier: 'http', binding: 'fleet', origin: 'https://fleet.example',
    secrets: { proof: 'SECRET' }, operations: [{ id: 'inspect', resourceType: 'node', pathTemplate: '/{resource.id}',
      method: 'GET', effect: 'read' }] }, { SECRET: secret }, { fetch: fetchSample });
  const manifest = adapterManifest.parse({ version: 1, carrier: 'http', id: 'inspect', resourceType: 'node', binding: 'fleet',
    effect: 'read', reads: [{ id: 'node', operation: 'inspect', path: '/{resource.id}' }] });
  const adapter = { adapterId: 'inspect', manifest, callerProjects: ['42'] };
  const registerWatch = vi.fn(async () => ({ status: 'ok' as const, connector: 'observe' as const, summary: 'pending',
    coverage: 'read', observedAt: new Date().toISOString(), truncated: false, source: 'watch' }));
  const server = using(await createObserve({ connections: new Map([['fleet', connection]]), adapters: [
    { ...adapter, key: 'one', resourceSlots: { id: 1 }, level: 'internal' },
    { ...adapter, key: 'two', resourceSlots: { id: 2 }, level: 'restricted' },
  ] }, async () => true, undefined, { registerWatch }));
  function room(sessionId: string, audience: 'internal' | 'restricted' = 'internal') {
    const { token } = server.issue({ sessionId, audience, permissionDomain: 'ops', speakerId: '7', expiresAt: Date.now() + 30000 });
    return async (args = {}, name = 'observe_resource') => {
      const result = await (await fetch(server.url + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + token,
        accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { adapterId: 'inspect', ...args } } }) })).json();
      return JSON.parse(result.result.content[0].text);
    };
  }
  const first = room('a'), wide = room('b', 'restricted');
  expect((await wide()).status).toBe('unauthorized');
  expect((await first({ resourceKey: 'two' })).status).toBe('unauthorized');
  expect(fetchSample).not.toHaveBeenCalled();
  expect(await first()).toMatchObject({ connector: 'adapter', status: 'ok', data: { note: '[redacted]' } });
  timestamp -= 500;
  expect((await first()).status).toBe('conflicting_evidence');
  expect((await room('c')()).status).toBe('ok');
  expect((await wide({ resourceKey: 'two' })).status).toBe('ok');
  const watch = { kind: 'adapter', targetId: 'task' };
  for (const patch of [{ binding: 'other' }, { resourceKey: 'two' }, { projectId: 99 }, { targetId: secret }])
    expect((await first({ ...watch, ...patch }, 'register_watch')).status).toBe('unauthorized');
  expect(registerWatch).not.toHaveBeenCalled();
  expect((await first(watch, 'register_watch')).status).toBe('ok');
  expect(registerWatch).toHaveBeenCalledExactlyOnceWith({ ...watch, adapterId: 'inspect', resourceKey: 'one', binding: 'fleet' });
});
