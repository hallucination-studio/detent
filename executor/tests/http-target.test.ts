import { adapterModule } from './adapter-fixture.ts';
import { expect, it } from 'vitest';
import { createAdapterTarget, EphemeralSecretStore, resolveConnection } from '../index.ts';
import { digest } from '../seal.ts';
import { native } from './native-fixture.ts';

function setup(status: number, etag = '"revision"') {
  const posts: Request[] = [];
  let state = 1, confirmed = status === 204;
  const spec = { id: 'patch', binding: 'api', version: 1, resourceType: 'config',
    carrier: 'http', effect: 'write', input: { slots: { type: 'integer', min: 1, max: 5 } } };
  const module = (readPath = '/current', patch = {}) => adapterModule(spec, `
    export const reads = () => [{ id: 'current', path: ${JSON.stringify(readPath)}, operation: 'current' }];
    export const plan = ({reads}) => ({ state: { state: reads.current.state } });
    export const render = ({input,meta}) => [{ method: 'PATCH', path: '/config', idempotencyHeader: 'Idempotency-Key',
      ifMatchHeader: true, headers: { 'X-Effect': meta.effectId }, json: { slots: input.slots }, ...${JSON.stringify(patch)} }];
    export const reconcileReads = () => [{ id: 'check', operation: 'check', path: '/requests/{meta.effectId}', optional: true }];
    export const reconcile = ({response}) => ({ state: response?.applied ? 'applied' : 'unknown' });`);
  const manifest = module().meta;
  const f = native({ kind: 'adapter', adapterId: manifest.id, adapterDigest: digest(manifest), carrier: 'http',
    binding: 'api', resourceType: 'config', resourceSlots: {}, effect: 'write', units: 1, inputSchema: manifest.input },
  async (url, init) => {
    const req = new Request(url, init);
    expect(req.redirect).toBe('error');
    if (req.method === 'GET') {
      expect(req.headers.get('authorization')).toBe('Bearer reader-key');
      if (req.url.endsWith('/current')) return Response.json({ state }, { headers: { etag } });
      if (confirmed && req.url.endsWith('/requests/' + posts[0].headers.get('x-effect'))) return Response.json({ applied: true });
      return new Response(null, { status: 404 });
    }
    posts.push(req);
    if (status === 0) throw Error('lost');
    return new Response(null, { status });
  });
  const create = (origin = f.options.baseUrl, readPath?: string, patch = {}) => {
    const c = resolveConnection({ binding: 'api', origin, carrier: 'http',
      read: { kind: 'bearer', tokenEnv: 'READ' }, write: { kind: 'bearer', tokenEnv: 'WRITE' },
      operations: [{ id: 'current', resourceType: 'config', method: 'GET', effect: 'read', pathTemplate: '/current' },
        { id: 'check', resourceType: 'config', method: 'GET', effect: 'read', pathTemplate: '/requests/{meta.effectId}' },
        { id: 'patch', resourceType: 'config', method: 'PATCH', effect: 'write', pathTemplate: '/config' }],
    }, { READ: f.options.readToken, WRITE: f.options.writeToken });
    return createAdapterTarget({ ...f.options, adapter: module(readPath, patch),
      connections: new Map([['api', c]]), resourceSlots: {}, secrets: new EphemeralSecretStore() });
  };
  return { ...f, posts, create, drift: () => state++, confirm: () => { confirmed = true; } };
}

it.each([204, 400, 0, 202])('handles REST status %s with persisted attempts, conditional writes and independent lookup', async status => {
  const f = setup(status);
  const t = f.create();
  const r = await f.request(t, { slots: 3 });
  expect(r.expectedVersion).toBe('"revision"');
  if (!status) await expect(t.send(r)).rejects.toThrow('SEND_UNCERTAIN');
  else await t.send(r);
  await f.create().send(r);
  expect(f.posts).toHaveLength(1);
  const post = f.posts[0];
  expect(post.url).toBe('https://api.example/config');
  expect(post.method).toBe('PATCH');
  expect(post.headers.get('authorization')).toBe('Bearer writer-key');
  expect(post.headers.get('if-match')).toBe('"revision"');
  expect(post.headers.get('x-effect')).toBe(r.effectId);
  expect(post.headers.get('idempotency-key')).toBe(digest([r.effectId, r.target, 'main']));
  expect(await post.json()).toEqual({ slots: 3 });
  if (status === 0 || status === 202) {
    expect(await f.create().lookup(r.effectId)).toBeUndefined();
    f.confirm();
  }
  expect(await f.create().lookup(r.effectId)).toEqual({ effectId: r.effectId, requestDigest: digest(r),
    applied: status === 400 ? 0 : 1, result: status === 400 ? 'rejected' : 'applied' });
});

it('refuses origin changes, unsafe paths, credential header substitution and baseline drift', async () => {
  const f = setup(204);
  await expect(f.create('http://external.example').read()).rejects.toThrow('INVALID_ORIGIN');
  for (const path of ['/%2e%2e/x', 'bad'])
    await expect(f.create(undefined, path).read()).rejects.toThrow();
  for (const patch of [{ path: '//evil' }, { idempotencyHeader: 'authorization' }]) {
    const g = setup(204);
    const t = g.create(undefined, undefined, patch);
    await expect(t.send(await g.request(t, { slots: 2 }))).rejects.toThrow(/OPERATION_DENIED|HEADER_DENIED/);
    expect(g.posts).toHaveLength(0);
  }
  const r = await f.request(f.create(), { slots: 2 });
  await f.create('https://other.example').send(r);
  expect(await f.create().lookup(r.effectId)).toMatchObject({ result: 'stale' });
  const next = await f.request(f.create(), { slots: 3 });
  f.drift();
  await f.create().send(next);
  expect(f.posts).toHaveLength(0);
  expect(await f.create().lookup(next.effectId)).toMatchObject({ result: 'stale' });
});

it('never uses a weak revision as a precondition', async () => {
  const f = setup(204, 'W/"rev"'), t = f.create();
  await t.send(await f.request(t, { slots: 2 }));
  expect(f.posts[0].headers.has('if-match')).toBe(false);
});

it('allows higher-epoch retry only after a prior attempt is proven zero-effect', async () => {
  let phase: 'pending' | 'rejected' | 'applied' = 'pending';
  const posts: Request[] = [];
  const adapter = adapterModule({ id: 'patch', binding: 'api', version: 1, resourceType: 'config',
    carrier: 'http', effect: 'write', input: { slots: { type: 'integer', min: 1, max: 5 } } }, `
    export const reads = () => [{ id: 'current', path: '/current', operation: 'current' }];
    export const plan = ({ reads }) => ({ state: { state: reads.current.state } });
    export const render = ({meta,input}) => [{ method: 'PATCH', path: '/config', headers: { 'X-Effect': meta.effectId }, json: { slots: input.slots } }];
    export const reconcileReads = () => [{ id: 'check', operation: 'check', path: '/requests/{meta.effectId}', optional: true }];
    export const reconcile = ({response}) => ({state: response?.phase});`);
  const { meta: manifest } = adapter;
  const f = native({ kind: 'adapter', adapterId: manifest.id, adapterDigest: digest(manifest), carrier: 'http',
    binding: 'api', resourceType: 'config', resourceSlots: {}, effect: 'write', units: 1, inputSchema: manifest.input },
  async (url, init) => {
    const req = new Request(url, init);
    if (req.method === 'GET') {
      if (req.url.endsWith('/current')) return Response.json({ state: 1 }, { headers: { etag: '"rev-1"' } });
      return phase === 'pending' ? new Response(null, { status: 404 }) : Response.json({ phase });
    }
    posts.push(req);
    return new Response(null, { status: 202 });
  });
  const create = () => {
    const c = resolveConnection({ binding: 'api', origin: f.options.baseUrl, carrier: 'http',
      read: { kind: 'bearer', tokenEnv: 'READ' }, write: { kind: 'bearer', tokenEnv: 'WRITE' },
      operations: [{ id: 'current', resourceType: 'config', method: 'GET', effect: 'read', pathTemplate: '/current' },
        { id: 'check', resourceType: 'config', method: 'GET', effect: 'read', pathTemplate: '/requests/{meta.effectId}' },
        { id: 'patch', resourceType: 'config', method: 'PATCH', effect: 'write', pathTemplate: '/config' }],
    }, { READ: f.options.readToken, WRITE: f.options.writeToken });
    return createAdapterTarget({ ...f.options, adapter, connections: new Map([['api', c]]),
      resourceSlots: {}, secrets: new EphemeralSecretStore() });
  };

  const t1 = create();
  const r1 = await f.request(t1, { slots: 4 }, 1);
  await t1.send(r1);
  expect(posts).toHaveLength(1);
  expect(await create().lookup(r1.effectId)).toBeUndefined();

  // Uncertain in-flight attempt must never be superseded even by higher fencingEpoch
  const r2Early = { ...r1, fencingEpoch: 2, authorizedAt: r1.authorizedAt + 100 };
  await expect(create().send(r2Early)).rejects.toThrow('EFFECT_CONFLICT');
  expect(posts).toHaveLength(1);

  // Once proven rejected (0 applied), stale/equal epoch still conflicts, but strictly higher epoch supersedes cleanly
  phase = 'rejected';
  expect(await create().lookup(r1.effectId)).toEqual({
    effectId: r1.effectId, requestDigest: digest(r1), applied: 0, result: 'rejected',
  });
  await expect(create().send({ ...r1, authorizedAt: r1.authorizedAt + 50 })).rejects.toThrow('EFFECT_CONFLICT');

  phase = 'applied';
  // Wait: flip back to rejected during send() pre-check, then applied after second dispatch
  phase = 'rejected';
  const t2 = create();
  const r2 = await f.request(t2, { slots: 4 }, 2);
  await t2.send(r2);
  expect(posts).toHaveLength(2);
  phase = 'applied';
  expect(await create().lookup(r2.effectId)).toEqual({
    effectId: r2.effectId, requestDigest: digest(r2), applied: 1, result: 'applied',
  });

  // Once applied, even a higher epoch must conflict
  const r3 = { ...r2, fencingEpoch: 3, authorizedAt: r2.authorizedAt + 100 };
  await expect(create().send(r3)).rejects.toThrow('EFFECT_CONFLICT');
  expect(posts).toHaveLength(2);
});
