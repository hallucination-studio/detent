import { createHash, generateKeyPairSync } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Server, utils, type ServerChannel } from 'ssh2';
import { expect, it, onTestFinished, vi } from 'vitest';
import { HttpJumpServerClient, loadDeliveryConfig } from '../src/index.js';

async function bastion(exec: (channel: ServerChannel, command: string, user: string) => void) {
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  const parsed = utils.parseKey(key);
  if (parsed instanceof Error) throw parsed;
  const publicKey = parsed.getPublicSSH().toString('base64');
  const password = 'temporary/credential';
  const reader = 'reader-access-secret';
  const server = new Server({ hostKeys: [key] }, conn => {
    let user = '';
    conn.on('authentication', auth => {
      if (auth.method !== 'password' || auth.password !== password) return auth.reject(['password']);
      user = auth.username;
      auth.accept();
    }).on('ready', () => conn.on('session', accept => {
      accept().on('exec', (open, _reject, { command }) => exec(open(), command, user));
    }));
    // A client rejecting the pinned host key terminates the handshake on both ends.
    conn.on('error', (error: Error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET' && !error.message.includes('KEY_EXCHANGE_FAILED')) throw error;
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (String(url).endsWith('/accounts/')) return Response.json([{ username: 'guest', alias: 'account-uuid' }]);
    expect(String(url)).toBe('https://jms.test/api/v1/authentication/connection-token/');
    const { asset, ...body } = JSON.parse(String(init?.body));
    expect(body).toEqual({ account: 'account-uuid', protocol: 'ssh', connect_method: 'ssh_client' });
    if (asset === 'denied') return Response.json({ detail: 'permission denied ' + reader, value: password }, { status: 403 });
    return Response.json({ id: asset, value: password });
  });
  vi.stubGlobal('fetch', fetch);
  onTestFinished(async () => {
    vi.unstubAllGlobals();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  function client(pin = publicKey, timeout = 1) {
    return new HttpJumpServerClient(loadDeliveryConfig({ JUMPSERVER_BASE_URL: 'https://jms.test',
      JUMPSERVER_KOKO_HOST: '127.0.0.1', JUMPSERVER_KOKO_PORT: String((server.address() as AddressInfo).port), JUMPSERVER_KOKO_HOST_KEY: pin,
      JUMPSERVER_READONLY_TOKEN: reader, JUMPSERVER_JOB_TOKEN: 'writer', JUMPSERVER_TIMEOUT_MS: String(timeout) }));
  }
  return { client, fetch, password, reader, publicKey };
}

it('uses the authorized alias and signed-in user, preserves both streams and isolates token and exit failures', async () => {
  const scripts: string[] = [];
  const { client, password, reader, publicKey } = await bastion((stream, script, user) => {
    scripts.push(script);
    stream.write(user + ' ' + password);
    stream.stderr.write('stderr ' + reader);
    stream.exit(user === 'JMS-web' ? 0 : 7);
    stream.end();
  });
  const logs = vi.spyOn(console, 'error');
  onTestFinished(() => logs.mockRestore());
  const pin = 'SHA256:' + createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('base64').replace(/=+$/, '');
  const result = await client(pin).runShell({ assetIds: ['web', 'denied', 'broken'], commands: ['date', 'uptime'], account: 'guest' });
  expect(result).toMatchObject({ status: 'FAILED', hosts: [{ assetId: 'web', exitCode: 0 },
    { assetId: 'denied', error: expect.stringContaining('koko:token: JumpServer HTTP 403') },
    { assetId: 'broken', exitCode: 7, error: 'koko:exec: exit 7' }], truncated: false });
  expect(result.outputSummary).toContain('stderr ***');
  expect(result.outputSummary).toContain('JMS-web ***');
  expect(result.outputSummary).toContain('permission denied ***');
  expect(scripts).toHaveLength(2);
  expect(scripts[0]).toMatch(/set \+e[\s\S]*date[\s\S]*uptime/);
  await expect(client(pin, 5000).runShell({ write: true, assetIds: ['web', 'denied'], commands: ['systemctl reload nginx'],
    signal: AbortSignal.timeout(5000) })).rejects.toThrow('403');
  expect(scripts).toHaveLength(2);
  const rejected = await client('wrong-key').runShell({ assetIds: ['web'], commands: ['uptime'] });
  expect(rejected.outputSummary).toMatch(/koko:connect: .*host/i);
  expect(scripts).toHaveLength(2);
  for (const secret of [reader, password]) expect(JSON.stringify([result, logs.mock.calls])).not.toContain(secret);
});

it('caps combined stream bytes and tears down a running exec on turn cancellation', async () => {
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  let startedCount = 0;
  let closedCount = 0;
  let disconnected!: () => void;
  const closed = new Promise<void>(resolve => { disconnected = resolve; });
  const { client, fetch } = await bastion((stream, command) => {
    if (command === 'uptime') {
      stream.write(Buffer.alloc(64000, 97));
      stream.stderr.end('界'.repeat(2000));
      stream.exit(0);
      stream.end();
    } else {
      stream.once('close', () => { if (++closedCount === 8) disconnected(); }).resume();
      if (++startedCount === 8) started();
    }
  });
  const controller = new AbortController();
  const api = client(undefined, 10000);
  const request = { assetIds: ['host'], commands: ['uptime'], signal: controller.signal };
  const large = await api.runShell(request);
  expect(large).toMatchObject({ status: 'SUCCESS', truncated: true });
  expect(Buffer.byteLength(large.outputSummary)).toBeLessThanOrEqual(65536);
  const assetIds = Array.from({ length: 9 }, (_, i) => 'host-' + i);
  const stalled = api.runShell({ ...request, assetIds, commands: ['sleep 60'] });
  await running;
  controller.abort(Error('本轮执行超时'));
  const result = await stalled;
  expect(result).toMatchObject({ status: 'FAILED', hosts: [
    ...Array(8).fill({ error: 'koko:exec: 本轮执行超时' }), { assetId: 'host-8', error: 'koko:token: 本轮执行超时' },
  ] });
  expect(fetch.mock.calls.some(([url]) => String(url).includes('/host-8/'))).toBe(false);
  await closed;
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  expect(fetch.mock.calls.every(([, init]) => init?.signal?.aborted && init.signal.reason === controller.signal.reason)).toBe(true);
});

it('expires a stalled write while the caller still holds its lease', async () => {
  const { client } = await bastion(stream => { stream.resume(); });
  const lease = new AbortController();
  await expect(client(undefined, 350).runShell({ write: true, assetIds: ['web'], commands: ['systemctl reload nginx'], signal: lease.signal })).rejects.toThrow('远端执行结果待核对');
  expect(lease.signal.aborted).toBe(false);
});
