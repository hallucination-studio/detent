import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  StorageError, applyMigrations, decodeUtf8, encodeUtf8, fromMysqlUtcDatetime,
  safeNumber, toMysqlUtcDatetime, type MysqlExecutor,
} from '../src/index.js';
import { createTestDatabase } from './mysql-harness.js';

describe('MySQL 8 integration', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  const migrations = [{ id: '001_init', statements: [
    'CREATE TABLE ids (k VARBINARY(32) PRIMARY KEY, label VARCHAR(32) UNIQUE, dt DATETIME(3) NOT NULL)',
    'CREATE TABLE items (id INT PRIMARY KEY AUTO_INCREMENT, n INT NOT NULL CHECK (n > 0))',
    'CREATE TABLE refs_test (item INT, FOREIGN KEY (item) REFERENCES items(id))',
  ] }];
  beforeAll(async () => {
    db = await createTestDatabase([{ domain: 'storage', migrations }], { isolated: true });
  }, 15000);
  afterAll(async () => { await db?.close(); }, 15000);

  it('serializes advisory work across pools and supports immediate timeout', async () => {
    const peer = db.createClient();
    const order: string[] = [];
    const contender = vi.fn(async () => { order.push('second'); });
    let waiting: Promise<void> | undefined;
    await db.client.withAdvisoryLock('shared', async () => {
      order.push('first');
      await expect(peer.withAdvisoryLock('shared', contender, { timeoutSeconds: 0 }))
        .rejects.toMatchObject({ kind: 'LOCK_WAIT_TIMEOUT' });
      waiting = peer.withAdvisoryLock('shared', contender);
      await new Promise(resolve => setTimeout(resolve, 50));
      order.push('first finished');
    });
    await waiting;
    expect(order).toEqual(['first', 'first finished', 'second']);
  });

  it('allows different names and different databases to lock concurrently', async () => {
    const peer = db.createClient();
    const other = await createTestDatabase([], { isolated: true });
    try {
      await db.client.withAdvisoryLock('shared', async () => {
        const immediate = { timeoutSeconds: 0 };
        await expect(peer.withAdvisoryLock('distinct', async () => true, immediate)).resolves.toBe(true);
        await expect(other.client.withAdvisoryLock('shared', async () => true, immediate)).resolves.toBe(true);
      });
    } finally {
      await other.close();
    }
  });

  it('releases advisory locks on caller failure and preserves the error', async () => {
    const failure = Error('work failed');
    await expect(db.client.withAdvisoryLock('shared', async () => { throw failure; })).rejects.toBe(failure);
    await expect(db.createClient().withAdvisoryLock('shared', async () => true, { timeoutSeconds: 0 })).resolves.toBe(true);
  });

  it('checks out strict UTC sessions with the configured lock timeout', async () => {
    const client = db.createClient({ connectionLimit: 2, lockWaitTimeoutSeconds: 5 });
    expect(await client.ping()).toBe(true);
    const sessions = await Promise.all([1, 2].map(() => client.query(
      'SELECT @@session.time_zone AS tz, @@session.sql_mode AS modes, @@session.innodb_lock_wait_timeout AS seconds_wait, DATABASE() AS db')));
    for (const [session] of sessions) {
      expect(session).toMatchObject({ tz: '+00:00', db: db.database });
      expect(session.modes).toContain('STRICT_ALL_TABLES');
      expect(safeNumber(session.seconds_wait)).toBe(5);
    }
    const now = await client.utcNow();
    expect(new Date(now).toISOString()).toBe(now);
  });

  it('preserves binary keys, case, trailing spaces and DATETIME(3) past 2038', async () => {
    const iso = '2099-01-01T00:00:00.000Z';
    const labels = ['A', 'a', 'a '];
    for (const label of labels) await db.client.execute('INSERT INTO ids VALUES (?, ?, ?)',
      [encodeUtf8(label, 32), label, toMysqlUtcDatetime(iso)]);
    const rows = await db.client.query('SELECT k, label, dt, COLLATION(label) AS col FROM ids ORDER BY k');
    expect(rows.map(row => decodeUtf8(row.k))).toEqual(labels);
    expect(rows.map(row => row.label)).toEqual(labels);
    for (const row of rows) {
      expect(row.col).toBe('utf8mb4_0900_bin');
      expect(fromMysqlUtcDatetime(row.dt)).toBe(iso);
    }
  });

  it('commits on one connection, rolls back domain errors and enforces read-only transactions', async () => {
    let captured: MysqlExecutor | undefined;
    const result = await db.client.transaction(async tx => {
      captured = tx;
      const [first] = await tx.query('SELECT CONNECTION_ID() AS id');
      const insert = await tx.execute('INSERT INTO items (n) VALUES (?)', [5]);
      const [last] = await tx.query('SELECT CONNECTION_ID() AS id');
      expect(last.id).toBe(first.id);
      return insert;
    });
    expect(result.affectedRows).toBe(1);
    expect(result.insertId).toBeGreaterThan(0n);
    await expect(captured!.query('SELECT 1')).rejects.toMatchObject({ kind: 'UNAVAILABLE' });
    const domainError = Error('domain rejected');
    await expect(db.client.transaction(async tx => {
      await tx.execute('UPDATE items SET n = 6 WHERE id = ?', [result.insertId]);
      throw domainError;
    })).rejects.toBe(domainError);
    await expect(db.client.transaction(tx => tx.execute('UPDATE items SET n = 7'), { readOnly: true }))
      .rejects.toMatchObject({ errno: 1792 });
    expect(await db.client.query('SELECT n FROM items WHERE id = ?', [result.insertId])).toEqual([{ n: 5 }]);
  });

  it('maps duplicate, check and foreign key constraints', async () => {
    const insert = 'INSERT INTO items (id, n) VALUES (100, 1)';
    await db.client.execute(insert);
    await expect(db.client.execute(insert)).rejects.toMatchObject({ kind: 'DUPLICATE_KEY', errno: 1062 });
    await expect(db.client.execute('INSERT INTO items (n) VALUES (-1)')).rejects
      .toMatchObject({ kind: 'CHECK_VIOLATION', errno: 3819 });
    await expect(db.client.execute('INSERT INTO refs_test VALUES (9999)')).rejects
      .toMatchObject({ kind: 'FOREIGN_KEY', errno: 1452 });
  });

  it('records only completed migrations and scopes IDs to each domain', async () => {
    expect(await applyMigrations(db.client, 'storage', migrations)).toEqual([]);
    const id = migrations[0].id;
    await expect(applyMigrations(db.client, 'other', [{ id, statements: ['INVALID SQL'] }])).rejects.toBeInstanceOf(StorageError);
    const entries = [{ id, statements: ['CREATE TABLE extra (id INT)'] }];
    expect(await applyMigrations(db.client, 'other', entries)).toEqual([id]);
    expect(await applyMigrations(db.client, 'other', entries)).toEqual([]);
  });

  it('closes idempotently and refuses new work', async () => {
    const client = db.createClient();
    await client.ping();
    expect(client.closed).toBe(false);
    await Promise.all([client.close(), client.close()]);
    expect(client.closed).toBe(true);
    const work = vi.fn();
    for (const operation of [() => client.query('SELECT 1'), () => client.execute('DELETE FROM items'),
      () => client.transaction(work), () => client.ping()])
      await expect(operation()).rejects.toMatchObject({ kind: 'UNAVAILABLE' });
    expect(work).not.toHaveBeenCalled();
  });
});
