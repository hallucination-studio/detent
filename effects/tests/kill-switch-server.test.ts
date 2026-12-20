import { createHmac, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createKillSwitchServer, handleKillSwitchRequest, parseShrinkActionsConfig,
  type KillSwitchServerOptions } from '../src/kill-switch-server.js';

const secret = 'p0-test-secret';
const path = '/callbacks/kill-switch';
const payload = { resourceScope: 'sample', action: 'pause_consumer', requestId: randomUUID() };
const body = JSON.stringify(payload);
const sign = (raw: string) => createHmac('sha256', secret).update(raw).digest('hex');
function post(raw: string, signature: string | null = 'sha256=' + sign(raw)) {
  return new Request('http://localhost' + path, { method: 'POST', body: raw,
    headers: signature === null ? {} : { 'x-detent-signature': signature } });
}

function fixture() {
  const trigger = vi.fn<KillSwitchServerOptions['killSwitch']['trigger']>(async (resourceScope, action) =>
    ({ resourceScope, action, protectionEpoch: 1 }));
  const onError = vi.fn();
  const options = { secret, killSwitch: { trigger }, onError };
  return { server: createKillSwitchServer(options), options, trigger, onError };
}

describe('kill switch HTTP unit', () => {
  it('parses only scoped shrink actions and defaults to an empty allowlist', () => {
    expect(parseShrinkActionsConfig(undefined)).toEqual({});
    expect(parseShrinkActionsConfig('')).toEqual({});
    expect(parseShrinkActionsConfig('{" sample ":["throttle_rate","degrade_readonly"]}'))
      .toEqual({ sample: ['throttle_rate', 'degrade_readonly'] });
    for (const raw of ['{', 'null', '[]', '42', '"scope"', '{"sample":["grant_write"]}', '{"sample":"pause_consumer"}',
      '{" ":[]}', '{"__proto__":[]}', '{"constructor":[]}', '{" prototype ":[]}'])
      expect(() => parseShrinkActionsConfig(raw)).toThrow();
  });

  it('requires a nonblank secret in both entrypoints', async () => {
    const { options } = fixture();
    expect(() => createKillSwitchServer({ ...options, secret: '' })).toThrow('KILL_SWITCH_SECRET_REQUIRED');
    await expect(handleKillSwitchRequest(post(body), { ...options, secret: '  ' })).rejects.toThrow('KILL_SWITCH_SECRET_REQUIRED');
  });

  it('exposes only the health check and the POST callback', async () => {
    const { server, trigger } = fixture();
    const health = await server.handle(new Request('http://localhost/healthz'));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    for (const [method, route] of [['GET', path], ['POST', '/healthz'], ['POST', '/callbacks/reconcile']])
      expect((await server.handle(new Request('http://localhost' + route, { method }))).status).toBe(404);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('authenticates the raw bytes before parsing and enforces the byte limit', async () => {
    const { server, trigger } = fixture();
    for (const signature of [null, 'bad', sign(body + ' ')])
      expect((await server.handle(post(body, signature))).status).toBe(401);
    for (const raw of ['{', '{"resourceScope":"sample","action":"grant_write"}', JSON.stringify({ ...payload, extra: 1 }),
      JSON.stringify({ ...payload, requestId: 'invalid' })])
      expect((await server.handle(post(raw))).status).toBe(400);
    expect((await server.handle(post('x'.repeat(65537), null))).status).toBe(413);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('accepts prefixed and raw signatures and returns the protection epoch', async () => {
    const { server, trigger } = fixture();
    for (const signature of ['sha256=' + sign(body), sign(body)]) {
      const reply = await server.handle(post(body, signature));
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ resourceScope: 'sample', action: 'pause_consumer', protectionEpoch: 1 });
      expect(trigger).toHaveBeenCalledWith('sample', 'pause_consumer', payload.requestId);
    }
  });

  it.each([['SHRINK_ONLY_VIOLATION', 403], ['PROTECTION_REQUEST_CONFLICT', 409],
    ['STORAGE_PAYLOAD_TOO_LARGE', 413], ['PROTECTION_CONTENTION', 503], ['unexpected', 503]] as const)
    ('maps %s to %i without exposing the error', async (code, status) => {
      const { server, trigger, onError } = fixture();
      const error = Error(code);
      trigger.mockRejectedValueOnce(error);
      const reply = await server.handle(post(body));
      expect(reply.status).toBe(status);
      expect(await reply.json()).toEqual({ ok: false });
      if (status === 503) expect(onError).toHaveBeenCalledWith(error);
      else expect(onError).not.toHaveBeenCalled();
    });

  it('bounds streamed HTTP bodies before dispatch', async () => {
    const { server, trigger, onError } = fixture();
    function send(raw: string) {
      const req = Object.assign(Readable.from([Buffer.from(raw.slice(0, 32768)), Buffer.from(raw.slice(32768))]), {
        method: 'POST', url: path, headers: { 'x-detent-signature': sign(raw) },
      });
      return new Promise<Response>(resolve => {
        server.emit('request', req, { writeHead: (status: number) => ({
          end: (data: string) => resolve(new Response(data, { status })),
        }) });
      });
    }
    expect((await send(body.padEnd(65536))).status).toBe(200);
    const oversized = await send(body.padEnd(65537));
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ ok: false });
    expect(trigger).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });
});
