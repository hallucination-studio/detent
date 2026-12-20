import { afterEach, expect, it, vi } from 'vitest';
import { HttpObserver } from '../connectors/http.ts';
import { AdapterObserver, adapterManifest, EphemeralSecretStore, resolveConnection } from '../index.ts';
import { bounds } from '../connectors/types.ts';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const limits = bounds.parse({});
const source = { baseUrl: 'https://source.example', readToken: 'private-token', name: 'mon', level: 'internal' as const,
  paths: ['/metrics'], maxStalenessSeconds: 30 };

it('refuses missing identities, unauthorized reads and non-exact inputs before I/O and scrubs errors', async () => {
  const send = vi.fn<typeof fetch>();
  const connection = resolveConnection({ binding: 'nodes', carrier: 'http', origin: source.baseUrl,
    read: { kind: 'bearer', tokenEnv: 'READ' }, operations: [{ id: 'snapshot', resourceType: 'node',
      pathTemplate: '/nodes/{resource.node}', method: 'GET', effect: 'read' }] }, { READ: source.readToken }, { fetch: send });
  const connections = new Map<string, typeof connection>();
  const observer = new AdapterObserver({ connections, secrets: new EphemeralSecretStore(), limits });
  const m = adapterManifest.parse({ id: 'snapshot', version: 1, carrier: 'http', binding: 'nodes', resourceType: 'node',
    effect: 'read', level: 'internal', reads: [{ id: 'state', operation: 'snapshot', path: '/nodes/{resource.node}' }] });
  const read = (input = {}) => observer.read(m, undefined, { node: 'a' }, input, 'internal');
  expect((await read()).status).toBe('unconfigured');
  connections.set('nodes', connection);
  expect((await observer.read(m, undefined, { node: 'a' }, {}, 'public')).status).toBe('unauthorized');
  for (const input of [{ node: 'b' }, { asset: 'x' }, { command: 'snapshot; echo' }])
    expect((await read(input)).status).not.toBe('ok');
  expect(send).not.toHaveBeenCalled();
  for (const status of [401, 403]) {
    send.mockResolvedValueOnce(new Response('private-token', { status }));
    const result = await read();
    expect(result.status).toBe('unauthorized');
    expect(JSON.stringify(result)).not.toContain('private-token');
  }
  send.mockResolvedValueOnce(Response.json({ key: 'private-token\nsecond', password: 'sensitive' }));
  expect((await read()).data).toEqual({ key: '[redacted]\nsecond' });
  expect(send.mock.calls[0][0]).toBe('https://source.example/nodes/a');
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
  expect(await read()).toMatchObject({ stale: true, sampleAgeSeconds: 60, maxStalenessSeconds: 30 });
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
