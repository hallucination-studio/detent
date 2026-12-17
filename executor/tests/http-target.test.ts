import { expect, it } from 'vitest';
import { declarativeHttpTarget } from '../index.ts';
import { digest } from '../seal.ts';
import { native } from './native-fixture.ts';

function setup(status: number) {
  const posts: Request[] = [];
  let state = 1, confirmed = false;
  const f = native({ kind: 'http', url: 'https://api.example/config', method: 'PATCH', fields: { slots: { min: 1, max: 5 } }, quota: 10 },
    async (url, init) => {
      const req = new Request(url, init);
      expect(req.redirect).toBe('error');
      if (req.method === 'GET') {
        expect(req.headers.get('authorization')).toBe('Bearer reader-key');
        if (req.url.endsWith('/current')) return Response.json({ state }, { headers: { etag: '"revision"' } });
        if (confirmed && req.url.endsWith('/requests/' + posts[0].headers.get('x-effect'))) return Response.json({ applied: true });
        return new Response(null, { status: 404 });
      }
      posts.push(req);
      if (status === 0) throw Error('lost');
      return new Response(null, { status });
    });
  const options = { ...f.options, readPath: '/current', writePath: '/config', reconcilePath: '/requests/{effectId}',
    writeMethod: 'PATCH' as const, idempotencyHeader: 'X-Effect' };
  return { ...f, options, posts, create: () => declarativeHttpTarget(options),
    drift: () => state++, confirm: () => { confirmed = true; } };
}

it.each([204, 400, 0, 202])('handles REST status %s with persisted attempts, conditional writes and independent lookup', async status => {
  const f = setup(status);
  const t = f.create();
  const r = await f.request(t, { slots: 3 });
  expect(r.expectedVersion).toBe(digest({ state: 1 }));
  if (!status) await expect(t.send(r)).rejects.toThrow('SEND_UNCERTAIN');
  else await t.send(r);
  await f.create().send(r);
  expect(f.posts).toHaveLength(1);
  const post = f.posts[0];
  expect(post.url).toBe('https://api.example/config');
  expect(post.headers.get('authorization')).toBe('Bearer writer-key');
  expect(post.headers.get('if-match')).toBe('"revision"');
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
  for (const patch of [{ writePath: '//evil' }, { readPath: '/%2e%2e/x' }, { reconcilePath: 'bad' },
    { idempotencyHeader: 'authorization' }, { baseUrl: 'https://other.example' }])
    expect(() => declarativeHttpTarget({ ...f.options, ...patch })).toThrow();
  const r = await f.request(f.create(), { slots: 2 });
  f.drift();
  await f.create().send(r);
  expect(f.posts).toHaveLength(0);
  expect(await f.create().lookup(r.effectId)).toMatchObject({ result: 'stale' });
});
