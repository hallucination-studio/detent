import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const children: ChildProcess[] = [];
const tempDirs: string[] = [];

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
    } catch {
      // Process still starting.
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
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('boots real channels/im/main.ts process, enforces HMAC on /webhooks/im, and shuts down cleanly on SIGTERM', async () => {
  const port = await freePort();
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

it('fails closed in channels/im/main.ts when DETENT_EXECUTOR_URL or dynamic hub mode is set without approval secret and independent auth', async () => {
  for (const extraEnv of [
    { DETENT_EXECUTOR_URL: 'http://127.0.0.1:9999' },
    { DETENT_GIT_REPO: '/tmp/nonexistent-hub', DETENT_CONNECTIONS: '[]' },
  ]) {
    const port = await freePort();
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

it('boots real executor/main.ts with local Git hub + pinned-cli binary, enforces /rpc bearer auth, and returns available ops', async () => {
  const port = await freePort();
  const root = mkdtempSync(join(tmpdir(), 'exec-e2e-'));
  tempDirs.push(root);
  const hubDir = join(root, 'hub');
  const changeDir = join(root, 'changes');
  const cliBin = join(root, 'deploy-ctl');
  const presetRoot = join(process.cwd(), 'examples/hub-presets/adapters/pinned-cli');
  writeFileSync(cliBin, [
    '#!/bin/sh',
    'printf \'{"revision":"v1.0.0","status":"ready"}\n\'',
  ].join('\n'), { mode: 0o755 });
  chmodSync(cliBin, 0o755);
  mkdirSync(join(hubDir, 'projects'), { recursive: true });
  mkdirSync(join(hubDir, 'adapters/pinned-cli'), { recursive: true });
  writeFileSync(join(hubDir, 'adapters/pinned-cli/service-deploy.mjs'),
    readFileSync(join(presetRoot, 'service-deploy.mjs'), 'utf8'));
  writeFileSync(join(hubDir, 'projects/api.yaml'), JSON.stringify({
    id: 'api',
    owners: { project: ['gitlab:7'] },
    resources: {
      svc: {
        binding: 'deploy-cli',
        type: 'service',
        identity: { namespace: 'prod', service: 'order-api' },
        allowedOperations: ['cli.service-deploy'],
      },
    },
    environments: {},
    repositories: {},
    httpSources: [],
  }));
  execFileSync('git', ['init', '-b', 'main', hubDir]);
  execFileSync('git', ['-C', hubDir, 'config', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', hubDir, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', hubDir, 'add', '.']);
  execFileSync('git', ['-C', hubDir, 'commit', '-m', 'init']);

  const conns = JSON.parse(readFileSync(join(presetRoot, 'connections.example.json'), 'utf8'));
  conns[0].binary = cliBin;
  const executorToken = 'exec-token-' + randomUUID();
  let stderr = '';
  const child = spawn(process.execPath, ['--import', 'tsx', 'executor/main.ts'], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOST: '127.0.0.1',
      DETENT_EXECUTOR_PORT: String(port),
      DETENT_EXECUTOR_TOKEN: executorToken,
      DETENT_AUTHORITY_MODE: 'cli',
      DETENT_PERMISSION_DOMAIN: 'smoke',
      DETENT_SOURCE_LEVEL: 'confidential',
      DETENT_GIT_REPO: hubDir,
      DETENT_GIT_REF: 'HEAD',
      DETENT_CHANGE_DIR: changeDir,
      DETENT_CONNECTIONS: JSON.stringify(conns),
      DEPLOY_CTL_TOKEN: 'deploy-secret-' + randomUUID(),
      DETENT_LEDGER_KEY: 'ledger-key-' + randomUUID(),
      DETENT_CHANGE_KEY: 'change-key-' + randomUUID(),
      DETENT_CARD_KEY: 'card-key-' + randomUUID(),
      DETENT_STORAGE_PROFILE: 'development',
      MYSQL_HOST: '127.0.0.1',
      MYSQL_DATABASE: 'detent_test_unused',
      MYSQL_USER: 'test',
      MYSQL_PASSWORD: 'pw-' + randomUUID(),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  child.stderr?.on('data', chunk => { stderr += String(chunk); });

  const rpcUrl = `http://127.0.0.1:${port}/rpc`;
  const room = {
    channel: 'cli', permissionDomain: 'smoke', projectId: 'api', topic: 'local',
    threadScope: 't1', speakerId: 'u1', audience: 'confidential', internal: false,
  };
  const body = JSON.stringify({ method: 'available', args: [room] });

  const deadline = Date.now() + 10_000;
  let unauthStatus = 0;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      unauthStatus = res.status;
      break;
    } catch {
      await new Promise(r => setTimeout(r, 100));
    }
  }
  expect(unauthStatus, stderr).toBe(403);

  const okRes = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + executorToken },
    body,
  });
  expect(okRes.status, stderr).toBe(200);
  const data = await okRes.json() as { ok: boolean; value: Array<{ policy: { operation: string } }> };
  expect(data.ok).toBe(true);
  expect(data.value.map(v => v.policy.operation)).toContain('api.svc.cli.service-deploy');

  child.kill('SIGTERM');
  const code = await new Promise<number | null>(resolve => child.once('exit', c => resolve(c)));
  expect(code, stderr).toBe(0);
});
