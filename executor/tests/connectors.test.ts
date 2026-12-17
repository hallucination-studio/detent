import { afterEach, expect, it, vi } from 'vitest';
import { HttpObserver } from '../connectors/http.ts';
import { JumpServer } from '../connectors/jumpserver.ts';
import { bounds } from '../connectors/types.ts';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const limits = bounds.parse({});
const config = { baseUrl: 'https://source.example', readToken: 'private-token', readonlyAccount: 'readonly',
  allowedAssets: ['a', 'b'], blockedAssets: ['b'], commands: ['snapshot'] };
const source = { ...config, name: 'mon', level: 'internal' as const, paths: ['/metrics'], maxStalenessSeconds: 30 };

it('refuses missing identities, denied assets and non-exact commands before I/O', async () => {
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', send);
  expect(await new JumpServer({}, limits).listAssets()).toMatchObject({
    status: 'unconfigured', missingLayers: ['JUMPSERVER_BASE_URL', 'JUMPSERVER_READ_TOKEN', 'JUMPSERVER_READONLY_ACCOUNT'],
  });
  const jump = new JumpServer(config, limits);
  for (const [asset, command] of [['b', 'snapshot'], ['x', 'snapshot'], ['a', 'snapshot; echo']])
    expect((await jump.inspectAsset(asset, command)).status).toBe('unauthorized');
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(Response.json(['a', 'b', 'hidden']));
  expect((await jump.listAssets()).data).toEqual({ assets: ['a'], commands: ['snapshot'] });
  for (const status of [401, 403]) {
    send.mockResolvedValueOnce(new Response('private-token', { status }));
    const result = await jump.inspectAsset('a', 'snapshot');
    expect(result.status).toBe('unauthorized');
    expect(result.missingLayers).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('private-token');
  }
  send.mockResolvedValueOnce(new Response('private-token\nsecond'));
  expect((await jump.inspectAsset('a', 'snapshot')).data).toBe('[redacted]\nsecond');
  expect(send.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'error' });
});

it('validates the ceiling, path, verb and window, limits response bytes and rows', async () => {
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', send);
  const observer = new HttpObserver([source], { ...limits, maxRows: 2, maxBytes: 40 });
  for (const result of [
    await observer.read('mon', '/metrics', 'public'), await observer.read('bad', '/metrics', 'restricted'),
    await observer.read('mon', '/metrics?redirect=1', 'internal'),
    await observer.read('mon', '/metrics', 'internal', 'POST' as 'GET'),
    await new HttpObserver([{ ...source, windowSeconds: 99999 }], limits).read('mon', '/metrics', 'internal'),
  ]) expect(result.status).toBe('unauthorized');
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(new Response('one\ntwo\nthree\n' + 'x'.repeat(200)));
  expect(await observer.read('mon', '/metrics', 'internal')).toMatchObject({ truncated: true, data: 'one\ntwo' });
  send.mockRejectedValueOnce(Error('sensitive error'));
  expect(await observer.read('mon', '/metrics', 'internal')).toMatchObject({ status: 'unavailable' });
});

it('flags stopped series despite a fresh neighbour and never invents a timestamp', async () => {
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', send);
  const now = 1797300000000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const observer = new HttpObserver([source], limits);
  const read = () => observer.read('mon', '/metrics', 'internal');
  send.mockResolvedValueOnce(Response.json({ data: { result: [
    { value: [now / 1000, '0'] }, { values: [[now / 1000 - 100, '1'], [now / 1000 - 60, '1']] },
  ] } }));
  expect(await read()).toMatchObject({ stale: true, sampleAgeSeconds: 60 });
  const response = () => new Response('green', { headers: { 'X-Sample-Timestamp': String(now) } });
  send.mockResolvedValueOnce(response()).mockResolvedValueOnce(response()).mockResolvedValueOnce(new Response('green'));
  expect((await read()).stale).toBe(false);
  clock.mockReturnValue(now + 30000);
  expect(await read()).toMatchObject({ stale: true, coverage: '样本时间已停止推进' });
  expect((await read()).sampleTime).toBeUndefined();
});

it('validates query grants before credentials and isolates freshness by normalized query', async () => {
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', send);
  const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => ['p' + i, 1]));
  const config = { ...source, readTokenEnv: 'METRICS_READ_TOKEN', allowedParams: ['service', 'window', 'bad key', ...Object.keys(many)] };
  const missing = new HttpObserver([{ ...config, readToken: ' ' }], limits);
  for (const q of [many, { forbidden: 1 }, { 'bad key': 'x' }, ...['', Infinity, NaN, 'x\n', 'x'.repeat(257)].map(window => ({ window }))])
    expect((await missing.read('mon', '/metrics', 'internal', 'GET', q)).status).toBe('unauthorized');
  expect(await missing.read('mon', '/metrics', 'internal')).toMatchObject({
    status: 'unconfigured', missingLayers: ['METRICS_READ_TOKEN'],
  });
  expect(send).not.toHaveBeenCalled();
  const observer = new HttpObserver([config], limits);
  const now = Date.now();
  for (const timestamp of [now, now - 1000, now - 2000]) send.mockResolvedValueOnce(Response.json({ timestamp }));
  const read = (q: Record<string, string | number>) => observer.read('mon', '/metrics', 'internal', 'GET', q);
  expect((await read({ window: 5, service: 'a&b' })).status).toBe('ok');
  expect(String(send.mock.calls[0][0])).toBe('https://source.example/metrics?service=a%26b&window=5');
  expect((await read({ service: 'b', window: 5 })).status).toBe('ok');
  expect((await read({ service: 'a&b', window: '5' })).status).toBe('conflicting_evidence');
});
