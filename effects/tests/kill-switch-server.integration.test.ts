import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import { EFFECTS_MIGRATIONS_DIR } from '../src/migrations.js';

const secret = 'p0-test-secret';
const path = '/callbacks/kill-switch';
const payload = { resourceScope: 'sample', action: 'pause_consumer', requestId: randomUUID() };
const body = JSON.stringify(payload);
const sign = (raw: string) => createHmac('sha256', secret).update(raw).digest('hex');

describe('MySQL 8 integration', () => {
  it('boots with only target settings, persists idempotent holds and exits on SIGTERM', async () => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const db = await createTestDatabase([{ domain: 'effects', dir: EFFECTS_MIGRATIONS_DIR }]);
    const { host, user, password, database, ssl, connectTimeoutMs } = db.config;
    const child = spawn(process.execPath, ['--import', 'tsx', 'effects/src/kill-switch-server.ts'], {
      env: {
        PATH: process.env.PATH, HOST: '127.0.0.1', DETENT_KILL_SWITCH_PORT: String(port),
        DETENT_STORAGE_PROFILE: 'development', DETENT_KILL_SWITCH_SECRET: secret,
        DETENT_SHRINK_ACTIONS: JSON.stringify({ sample: ['pause_consumer', 'block_new_writes'] }),
        DETENT_KILL_SWITCH_MYSQL_HOST: host, DETENT_KILL_SWITCH_MYSQL_PORT: String(db.config.port),
        DETENT_KILL_SWITCH_MYSQL_USER: user, DETENT_KILL_SWITCH_MYSQL_PASSWORD: password,
        DETENT_KILL_SWITCH_MYSQL_DATABASE: database, DETENT_KILL_SWITCH_MYSQL_CONNECT_TIMEOUT_MS: String(connectTimeoutMs),
        DETENT_KILL_SWITCH_MYSQL_SSL_REJECT_UNAUTHORIZED: String(ssl.rejectUnauthorized),
        DETENT_KILL_SWITCH_MYSQL_SSL_CA: ssl.ca ? process.env.DETENT_CONTROL_MYSQL_SSL_CA ?? process.env.MYSQL_SSL_CA : undefined,
      },
    });
    const exited = once(child, 'exit');
    const url = 'http://127.0.0.1:' + port;
    try {
      await vi.waitFor(async () => expect((await fetch(url + '/healthz')).status).toBe(200), { timeout: 10000 });
      const send = (raw: string) => fetch(url + path, { method: 'POST', body: raw,
        headers: { 'x-detent-signature': 'sha256=' + sign(raw) } });
      for (let i = 0; i < 2; i++) {
        const reply = await send(body);
        expect(reply.status).toBe(200);
        expect(await reply.json()).toEqual({ resourceScope: 'sample', action: 'pause_consumer', protectionEpoch: 1 });
      }
      expect((await send(JSON.stringify({ ...payload, action: 'block_new_writes' }))).status).toBe(409);
      expect(await db.client.query('SELECT action, protection_epoch FROM protections WHERE request_id=UUID_TO_BIN(?)',
        [payload.requestId])).toEqual([{ action: 'pause_consumer', protection_epoch: '1' }]);
      child.kill('SIGTERM');
      await expect(exited).resolves.toEqual([0, null]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await db.close();
    }
  });
});
