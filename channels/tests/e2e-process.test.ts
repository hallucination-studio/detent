import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { afterEach, expect, it } from 'vitest';

const children: ChildProcess[] = [];


async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw Error('PROCESS_HEALTH_TIMEOUT: ' + url);
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => {
        child.once('exit', resolve);
        setTimeout(resolve, 2000).unref();
      });
    }
  }
});

it('boots real channels/im/main.ts process, enforces HMAC on /webhooks/im, and shuts down cleanly on SIGTERM', async context => {
  const port = await freePort().catch(error => {
    if (error.code === 'EPERM') return context.skip('Local loopback listeners are disabled by the sandbox');
    throw error;
  });
  const secret = 'im-e2e-secret-' + randomUUID();
  let stderr = '';
  const child = spawn(process.execPath, ['--import', 'tsx', 'channels/im/main.ts'], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOST: '127.0.0.1',
      DETENT_IM_PORT: String(port),
      DETENT_IM_OUTBOUND_URL: 'https://chat.example/webhook',
      DETENT_IM_SIGNING_SECRET: secret,
      DEEPSEEK_API_KEY: 'unused-smoke-key-' + randomUUID(),
      DETENT_PERMISSION_DOMAIN: 'smoke',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  child.stderr?.on('data', chunk => { stderr += String(chunk); });

  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base + '/healthz');
  const health = await (await fetch(base + '/healthz')).json();
  expect(health).toEqual({ ok: true });

  const payload = JSON.stringify({
    channel: 'im', workspaceId: 'ws1', threadId: 't1', messageId: 'm1', senderId: 'u1',
    text: 'ping', mentionedBot: true, audience: 'internal', internal: false,
    timestamp: new Date().toISOString(),
  });
  expect((await fetch(base + '/webhooks/im', { method: 'POST', body: payload })).status).toBe(403);
  expect((await fetch(base + '/webhooks/im', {
    method: 'POST',
    headers: { 'x-detent-signature': 'sha256=bad' },
    body: payload,
  })).status).toBe(403);
  expect((await fetch(base + '/webhooks/unconfigured', { method: 'POST', body: payload })).status).toBe(404);

  // Valid signature on a non-mentioned message returns 204 without invoking model.
  const quiet = JSON.stringify({
    channel: 'im', workspaceId: 'ws1', threadId: 't1', messageId: 'm2', senderId: 'u1',
    text: 'background chatter', mentionedBot: false, audience: 'internal', internal: false,
    timestamp: new Date().toISOString(),
  });
  const sig = 'sha256=' + createHmac('sha256', secret).update(quiet).digest('hex');
  expect((await fetch(base + '/webhooks/im', {
    method: 'POST',
    headers: { 'x-detent-signature': sig },
    body: quiet,
  })).status).toBe(204);

  child.kill('SIGTERM');
  const code = await new Promise<number | null>(resolve => child.once('exit', c => resolve(c)));
  expect(code, stderr).toBe(0);
});

it('fails closed in channels/im/main.ts when DETENT_EXECUTOR_URL is set without approval secret and independent auth', async () => {
  for (const extraEnv of [
    { DETENT_EXECUTOR_URL: 'http://127.0.0.1:9999' },
    { DETENT_EXECUTOR_URL: 'http://127.0.0.1:9999', DETENT_EXECUTOR_TOKEN: randomUUID(), BOT_TURN_KEY: randomUUID() },
  ]) {
    const port = 0;
    const child = spawn(process.execPath, ['--import', 'tsx', 'channels/im/main.ts'], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOST: '127.0.0.1',
        DETENT_IM_PORT: String(port),
        DETENT_IM_OUTBOUND_URL: 'https://chat.example/webhook',
        DETENT_IM_SIGNING_SECRET: 'im-e2e-secret-' + randomUUID(),
        DEEPSEEK_API_KEY: 'unused-smoke-key-' + randomUUID(),
        DETENT_PERMISSION_DOMAIN: 'smoke',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    const code = await new Promise<number | null>(resolve => child.once('exit', c => resolve(c)));
    expect(code).not.toBe(0);
  }
});
