import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi, type TestContext } from 'vitest';
import { EffectClearinghouse, CLEARINGHOUSE_MIGRATIONS_DIR } from '../../clearinghouse/src/index.ts';
import { createKillSwitchServer, EFFECTS_MIGRATIONS_DIR, ShrinkOnlyKillSwitch } from '../../effects/src/index.ts';
import { createTestDatabase } from '../../storage/tests/mysql-harness.ts';
import { Executor, Seals, mysqlTarget, registeredRows, targetMigration, type Dispatch, type Policy, type Target } from '../index.ts';
import { gateway, snapshot } from '../connectors/target.ts';
import { digest } from '../seal.ts';
import { plan } from '../connectors/registry.ts';
import { jsonBody, listen } from '../server.ts';

const room = { channel: 'cli' as const, speakerId: '7', permissionDomain: 'team', projectId: 'p', topic: 'local',
  audience: 'confidential' as const, internal: false, threadScope: 'terminal' };
const policy = { project: 'p', domain: 'team', target: 'projection', operation: 'patch', resourceScope: 's',
  action: { kind: 'db', keys: ['a', 'b'], values: ['blue', 'green'] }, approvers: ['uid:7'],
  ttlSeconds: 600, budgetKey: 'batch', unknowns: '业务状态', level: 'internal' } satisfies Policy;

async function setup({ onTestFinished }: TestContext) {
  const db = await createTestDatabase([{ domain: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR }]);
  onTestFinished(() => db.close());
  const guards = await createTestDatabase([{ domain: 'effects', dir: EFFECTS_MIGRATIONS_DIR }]);
  onTestFinished(() => guards.close());
  const target = await createTestDatabase([{ domain: 'target', migrations: [targetMigration,
    { id: '002_projection', statements: ['CREATE TABLE projection (id VARCHAR(16) PRIMARY KEY, version INT, value VARCHAR(80)) ENGINE=InnoDB'] }] }]);
  onTestFinished(() => target.close());
  await target.client.execute("INSERT INTO projection VALUES ('a',1,'old'),('b',2,'old')");
  const key = randomBytes(32), secret = randomUUID();
  const dir = mkdtempSync(join(tmpdir(), 'changes-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = new EffectClearinghouse(db.client, key);
  const stop = new ShrinkOnlyKillSwitch(guards.client, { s: ['block_new_writes'] });
  let healthy = false;
  const endpoint = mysqlTarget(target.createClient(), target.client, guards.database, policy,
    registeredRows('projection', policy.action, '停止写入'), async () => healthy);
  const requests: Dispatch[] = [];
  const counted: Target = { ...endpoint, async send(r) {
    requests.push(r);
    expect((await ledger.activeAttempt(r.effectId))?.state).toBe('MAY_HAVE_APPLIED');
    await endpoint.send(r);
  } };
  const other = new EffectClearinghouse(db.createClient(), key);
  const launch = (writer = ledger) => new Executor(new Seals(dir, secret), writer, stop,
    [{ policy, origin: 'fixture', endpoint: counted }], async () => 'uid:7');
  const e = launch();
  async function approve(value = 'blue') {
    const c = await e.prepare(room, 'patch', { a: value });
    e.bind(c.id, room, 'terminal', 7);
    const grant = await e.authorize(c.id, 'local');
    return { c, grant, commit: (via = e) => via.commit(c.id, grant) };
  }
  const rows = () => target.client.query('SELECT * FROM projection ORDER BY id');
  return { ledger, other, e, endpoint, counted, approve, requests, stop, rows, restart: () => launch(other),
    recover: () => { healthy = true; }, target };
}

it('serializes concurrent grants and forks, preserving cumulative budget and signed proof after restart', async ctx => {
  const f = await setup(ctx);
  const { c, commit } = await f.approve();
  const fork = f.restart();
  expect(await f.other.latestReceipt(c.id)).toBeUndefined();
  await Promise.all([commit(), commit(fork), commit()]);
  expect(f.requests).toHaveLength(1);
  const audit = await f.target.client.query('SELECT effect FROM target_audit');
  expect(audit).toEqual([{ effect: Buffer.from(c.effectId, 'ascii') }]);
  expect(audit[0].effect).toHaveLength(64);
  expect(await f.endpoint.lookup(c.effectId)).toEqual({ effectId: c.effectId, applied: 1,
    requestDigest: digest(f.requests[0]), result: 'applied' });
  expect(await f.rows()).toEqual([{ id: 'a', version: 2, value: 'blue' }, { id: 'b', version: 2, value: 'old' }]);
  expect(await f.restart().status(c.id)).toMatchObject({ delivery: 'blocked', receipt: { outcome: 'CONFIRMED' } });
  const next = await f.approve('green');
  await next.commit();
  expect(f.requests).toHaveLength(1);
  expect(await f.ledger.getReservation(c.id)).toMatchObject({ consumed: 1, free: 0, released: 0 });
  const [receipt] = await f.ledger.listReceipts();
  expect(receipt.signature).toMatch(/^[a-f0-9]{64}$/);
  expect(await f.other.latestReceipt(c.id)).toEqual(receipt);
  f.recover();
  expect((await f.restart().reconcile(c.effectId)).delivery).toBe('done');
});

it('stops at an ambiguous durable marker and never sends through an unavailable ledger', async ctx => {
  const f = await setup(ctx);
  const { c, commit } = await f.approve();
  f.ledger.setAvailable(false);
  expect((await commit()).execution).toBe('unknown');
  f.ledger.setAvailable(true);
  const mark = f.ledger.markMayHaveApplied.bind(f.ledger);
  vi.spyOn(f.ledger, 'markMayHaveApplied').mockImplementationOnce(async (...args) => {
    await mark(...args);
    throw Error('COMMIT_ACK_LOST');
  });
  expect((await commit()).execution).toBe('unknown');
  await commit(f.restart());
  expect(f.requests).toHaveLength(0);
  expect((await f.ledger.getReservation(c.id)).reserved).toBe(1);
  expect((await f.restart().reconcile(c.effectId)).execution).toBe('unknown');
});

it('retains the reservation across a real target disconnect, then reconciles by effect ID with GET only', async ctx => {
  const f = await setup(ctx);
  let posts = 0;
  const server = await listen(async (req, res) => {
    if (req.method === 'POST' && req.url === '/effects' && req.headers.authorization === 'Bearer writer') {
      posts++;
      const request = await jsonBody(req) as Dispatch;
      if (req.headers['idempotency-key'] !== request.effectId) throw Error('WRONG_ID');
      await f.endpoint.send(request);
      res.destroy();
    } else if (req.method === 'GET' && req.headers.authorization === 'Bearer reader')
      res.end(JSON.stringify(await f.endpoint.lookup(req.url!.split('/').at(-1)!)));
    else res.writeHead(403).end();
  });
  ctx.onTestFinished(() => server.close());
  const remote = gateway(server.url, 'reader', 'writer');
  Object.assign(f.counted, { send: remote.send, lookup: remote.lookup });
  const { c, commit } = await f.approve();
  expect((await commit()).execution).toBe('unknown');
  expect((await f.other.getReservation(c.id)).reserved).toBe(1);
  expect(await f.other.hasPendingReconcile('s')).toBe(true);
  const resumed = f.restart();
  await commit(resumed);
  expect((await resumed.reconcile(c.effectId)).receipt?.outcome).toBe('CONFIRMED');
  expect((await f.ledger.getReservation(c.id)).consumed).toBe(1);
  expect(posts).toBe(1);
  expect((await f.rows())[0].version).toBe(2);
});

it('rejects drift before send and atomically enforces CAS, old fences and independent offline holds', async ctx => {
  const f = await setup(ctx);
  const changed = await f.approve();
  await f.target.client.execute("UPDATE projection SET version=3 WHERE id='a'");
  expect((await changed.commit()).execution).toBe('stale');
  expect(f.requests).toHaveLength(0);
  const ready = await f.approve();
  await ready.commit();
  const template = f.requests[0];
  const live = await f.endpoint.read();
  const payload = plan(policy, { a: 'green' }, live).payload;
  const current = { ...template, payload, expectedVersion: live.version, baselineDigest: snapshot(live),
    effectId: digest(['s', 'projection', 'patch', live.version, digest(payload)]) };
  await f.endpoint.send(current);
  expect((await f.endpoint.lookup(current.effectId))?.result).toBe('stale');
  const cas = { ...template, fencingEpoch: 3, effectId: digest('wrong-version') };
  await f.endpoint.send(cas);
  expect((await f.endpoint.lookup(cas.effectId))?.applied).toBe(0);
  const held = await f.approve('green');
  f.ledger.setAvailable(false);
  f.other.setAvailable(false);
  const secret = randomUUID();
  const svc = createKillSwitchServer({ secret, killSwitch: f.stop });
  const trigger = (action: string) => {
    const body = JSON.stringify({ action, resourceScope: 's' });
    return svc.handle(new Request('http://localhost/callbacks/kill-switch', { method: 'POST', body,
      headers: { 'x-detent-signature': createHmac('sha256', secret).update(body).digest('hex') } }));
  };
  expect((await trigger('clear')).status).toBe(400);
  expect((await trigger('block_new_writes')).status).toBe(200);
  const next = plan(policy, { b: 'blue' }, live).payload;
  const attempt = { ...current, payload: next, fencingEpoch: 5,
    effectId: digest(['s', 'projection', 'patch', live.version, digest(next)]) };
  await f.endpoint.send(attempt);
  expect((await f.endpoint.lookup(attempt.effectId))?.applied).toBe(0);
  f.ledger.setAvailable(true);
  expect((await held.commit()).execution).toBe('stale');
  expect(f.requests).toHaveLength(1);
  expect((await f.rows()).map(r => r.value)).toEqual(['blue', 'old']);
});
