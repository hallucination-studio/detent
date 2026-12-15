import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MAX_JSON_PAYLOAD_BYTES, MAX_TEXT_ID_BYTES, StorageError, applyMigrations, assertMaxBytes,
  classifyMysqlError, createRoleMysqlClient, decodeHexDigest, decodeUtf8, decodeUuid,
  encodeHexDigest, encodeJsonBlob, encodeUtf8, encodeUuid, fromMysqlUtcDatetime,
  isAmbiguousCommit, isDuplicateKey, isRetryableLockError, loadSqlMigrations, resolveMysqlConfig,
  safeNumber, splitSqlStatements, toMysqlUtcDatetime, unsignedBigInt, type MysqlExecutor,
} from '../src/index.js';
import { createTestDatabase } from './mysql-harness.js';

vi.mock('mysql2/promise', async importOriginal => {
  const driver = await importOriginal<typeof mysql>();
  return { ...driver, createPool: vi.fn(driver.createPool) };
});

const shared = { MYSQL_HOST: 'db.example', MYSQL_USER: 'shared', MYSQL_PASSWORD: 'private',
  MYSQL_DATABASE: 'test-db' };
const production = { ...shared, DETENT_STORAGE_PROFILE: 'production', MYSQL_PORT: '4000',
  MYSQL_SSL_REJECT_UNAUTHORIZED: 'false', MYSQL_SSL_CA: '/missing',
  DETENT_CONTROL_MYSQL_HOST: 'prod.example', DETENT_CONTROL_MYSQL_USER: 'control',
  DETENT_CONTROL_MYSQL_PASSWORD: 'secret', DETENT_CONTROL_MYSQL_DATABASE: 'control_db' };

describe('configuration', () => {
  it('defaults to TLS with shared development credentials and applies role settings first', () => {
    expect(resolveMysqlConfig('control', shared)).toMatchObject({
      role: 'control', profile: 'development', host: 'db.example', port: 3306, user: 'shared',
      database: 'test-db', connectionLimit: 10, connectTimeoutMs: 3000, lockWaitTimeoutSeconds: 3,
      ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: false },
    });
    for (const role of ['control', 'clearinghouse', 'kill_switch', 'egress'] as const) {
      const prefix = 'DETENT_' + role.toUpperCase() + '_MYSQL_';
      const config = resolveMysqlConfig(role, { ...shared, MYSQL_PORT: '4000', MYSQL_CONNECTION_LIMIT: '4',
        MYSQL_CONNECT_TIMEOUT_MS: '650', [prefix + 'USER']: role, [prefix + 'PORT']: '5000',
        [prefix + 'LOCK_WAIT_TIMEOUT_SEC']: '2' });
      expect(config).toMatchObject({ user: role, port: 5000, connectionLimit: 4, connectTimeoutMs: 650,
        lockWaitTimeoutSeconds: 2 });
    }
  });

  it('requires role credentials and verified TLS by default in production', () => {
    const overrides = { ...production, DETENT_CONTROL_MYSQL_SSL_REJECT_UNAUTHORIZED: 'false' };
    for (const field of ['HOST', 'USER', 'PASSWORD', 'DATABASE']) {
      expect(() => resolveMysqlConfig('control', { ...overrides, ['DETENT_CONTROL_MYSQL_' + field]: undefined }))
        .toThrow(/^MISSING_STORAGE_CONFIG$/);
    }
    expect(() => resolveMysqlConfig('control', production)).toThrow(/^MISSING_STORAGE_CONFIG$/);
    expect(resolveMysqlConfig('control', overrides)).toMatchObject({ host: 'prod.example', port: 3306,
      user: 'control', database: 'control_db', ssl: { rejectUnauthorized: false } });
    const dir = mkdtempSync(join(tmpdir(), 'storage-ca-'));
    try {
      const path = join(dir, 'ca.pem');
      writeFileSync(path, 'test PEM');
      for (const config of [resolveMysqlConfig('control', { ...shared, MYSQL_SSL_CA: path }),
        resolveMysqlConfig('control', { ...production, DETENT_CONTROL_MYSQL_SSL_CA: path })])
        expect(config.ssl).toEqual({ ca: 'test PEM', rejectUnauthorized: true, minVersion: 'TLSv1.2' });
      symlinkSync(path, path + '.link');
      for (const invalid of [dir, path + '.link', join(dir, 'private')])
        expect(() => resolveMysqlConfig('control', { ...shared, MYSQL_SSL_CA: invalid }))
          .toThrow(/^INVALID_STORAGE_SSL_CA$/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('rejects invalid fields without echoing any credentials', () => {
    for (const [field, value] of [['PORT', '0'], ['PORT', '65536'], ['PORT', '1.5'], ['DATABASE', 'bad.name'],
      ['DATABASE', 'x'.repeat(65)], ['CONNECTION_LIMIT', '101'], ['CONNECT_TIMEOUT_MS', '99'],
      ['CONNECT_TIMEOUT_MS', '60001'], ['LOCK_WAIT_TIMEOUT_SEC', '61'], ['SSL_REJECT_UNAUTHORIZED', 'off']])
      expect(() => resolveMysqlConfig('control', { ...shared, ['MYSQL_' + field]: value }))
        .toThrow(/^INVALID_STORAGE_CONFIG$/);
    expect(() => resolveMysqlConfig('control', { ...shared, DETENT_STORAGE_PROFILE: 'prod' }))
      .toThrow(/^INVALID_STORAGE_PROFILE$/);
  });
});

describe('codecs', () => {
  it('preserves UTF-8 bytes including a leading BOM and enforces byte limits', () => {
    const text = '\uFEFF中文🧪';
    expect(decodeUtf8(encodeUtf8(text, MAX_TEXT_ID_BYTES))).toBe(text);
    expect(decodeUtf8(text)).toBe(text);
    expect(() => encodeUtf8('\ud800', 8)).toThrow('INVALID_UTF8_STRING');
    expect(() => decodeUtf8(Uint8Array.of(0xc0, 0x80))).toThrow();
    expect(() => assertMaxBytes(new Uint8Array(3), 2)).toThrow('STORAGE_PAYLOAD_TOO_LARGE');
    expect(() => encodeUtf8('界', 2)).toThrow('STORAGE_PAYLOAD_TOO_LARGE');
    expect(decodeUtf8(encodeJsonBlob({ val: '界' }, MAX_JSON_PAYLOAD_BYTES))).toBe('{"val":"界"}');
    expect(() => encodeJsonBlob('界', 4)).toThrow('STORAGE_PAYLOAD_TOO_LARGE');
  });

  it('round trips fixed-width binary identifiers', () => {
    const digest = 'ab01'.repeat(16);
    const uuid = 'abcdef01-2345-4567-89ab-0123456789ab';
    expect(encodeHexDigest(digest)).toHaveLength(32);
    expect(decodeHexDigest(encodeHexDigest(digest))).toBe(digest);
    expect(encodeUuid(uuid)).toHaveLength(16);
    expect(decodeUuid(encodeUuid(uuid.toUpperCase()))).toBe(uuid);
    expect(() => encodeHexDigest(digest.toUpperCase())).toThrow();
    expect(() => decodeHexDigest(Buffer.alloc(31))).toThrow();
    expect(() => encodeUuid(uuid.replaceAll('-', ''))).toThrow();
    expect(() => decodeUuid(Buffer.alloc(17))).toThrow();
  });

  it('never silently rounds an integer', () => {
    expect(unsignedBigInt('18446744073709551615')).toBe(18446744073709551615n);
    expect(safeNumber(0n)).toBe(0);
    expect(safeNumber(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => safeNumber('9007199254740992')).toThrow('DATABASE_INTEGER_OVERFLOW');
    for (const value of [-1n, -1, 1.1, 2 ** 53, '01', '-1', ' 1', null, true])
      expect(() => unsignedBigInt(value)).toThrow('INVALID_DATABASE_INTEGER');
  });

  it('round trips UTC DATETIME(3) beyond 2038 with strict calendar validation', () => {
    const sql = '2099-01-01 00:00:00.123';
    const iso = '2099-01-01T00:00:00.123Z';
    expect(toMysqlUtcDatetime('2098-12-31T16:00:00.123-08:00')).toBe(sql);
    expect(toMysqlUtcDatetime('2099-01-01T08:00:00.123+08:00')).toBe(sql);
    expect(toMysqlUtcDatetime('2099-01-01T08:00:00.123+0800')).toBe(sql);
    expect(fromMysqlUtcDatetime(sql)).toBe(iso);
    expect(fromMysqlUtcDatetime(new Date(iso))).toBe(iso);
    expect(fromMysqlUtcDatetime('2100-01-01 00:00:00')).toBe('2100-01-01T00:00:00.000Z');
    for (const value of ['2099-02-29T00:00:00Z', '2099-01-01T00:00:00', 'invalid'])
      expect(() => toMysqlUtcDatetime(value)).toThrow('INVALID_TIMESTAMP');
    for (const value of ['2099-02-29 00:00:00', new Date(NaN), iso])
      expect(() => fromMysqlUtcDatetime(value)).toThrow('INVALID_TIMESTAMP');
  });
});

describe('driver errors', () => {
  it.each([[1062, 'DUPLICATE_KEY'], [1451, 'FOREIGN_KEY'], [1452, 'FOREIGN_KEY'],
    [3819, 'CHECK_VIOLATION'], [1213, 'DEADLOCK'], [1205, 'LOCK_WAIT_TIMEOUT'], [9999, 'OTHER']])
    ('classifies errno %i without disclosing SQL', (errno, kind) => {
      const raw = { errno, sqlState: '23000', message: 'private password', sql: 'SELECT secret' };
      const error = classifyMysqlError(raw);
      expect(error).toMatchObject({ kind, errno, sqlState: '23000', message: 'STORAGE_' + kind });
      expect(classifyMysqlError(error)).toBe(error);
      expect(isDuplicateKey(raw)).toBe(errno === 1062);
      expect(isRetryableLockError(error)).toBe(errno === 1213 || errno === 1205);
      expect(JSON.stringify(error)).not.toContain('secret');
    });

  it('distinguishes lost commit responses from ordinary unavailability', () => {
    for (const raw of [{ code: 'ECONNRESET' }, { code: 'PROTOCOL_CONNECTION_LOST' }, { code: 'ETIMEDOUT' },
      { errno: 2006 }, { errno: 2013 }, { errno: 1053 }, { errno: 4031 }]) {
      const query = classifyMysqlError(raw);
      expect(query.kind).toBe('UNAVAILABLE');
      expect(isAmbiguousCommit(classifyMysqlError(query, 'commit'))).toBe(true);
      expect(classifyMysqlError(raw, 'commit').message).toBe('STORAGE_AMBIGUOUS_COMMIT');
    }
    for (const code of ['ECONNREFUSED', 'ER_ACCESS_DENIED_ERROR', 'POOL_CLOSED', 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED'])
      expect(classifyMysqlError({ code }, 'commit').kind).toBe('UNAVAILABLE');
  });
});

describe('migration files', () => {
  it('only splits outside quoted identifiers, strings and comments', () => {
    const sql = "SELECT 'x;--', \"a;b\", `t;1`, 'a'';b', 'a\\';b'";
    expect(splitSqlStatements('-- note;\n' + sql + '; /* ignore; */ SELECT 1; ; -- end')).toEqual([sql, 'SELECT 1']);
    expect(() => splitSqlStatements("SELECT 'unfinished")).toThrow();
    expect(() => splitSqlStatements('/* unfinished')).toThrow();
  });

  it('loads ordered regular files and rejects invalid names and links', () => {
    const dir = mkdtempSync(join(tmpdir(), 'storage-sql-'));
    try {
      writeFileSync(join(dir, '002_b.sql'), 'SELECT 2;');
      writeFileSync(join(dir, '001_a.sql'), 'SELECT 1;');
      writeFileSync(join(dir, 'readme.md'), 'ignored');
      expect(loadSqlMigrations(dir)).toEqual([{ id: '001_a', statements: ['SELECT 1'] },
        { id: '002_b', statements: ['SELECT 2'] }]);
      symlinkSync(join(dir, '001_a.sql'), join(dir, '003_link.sql'));
      expect(() => loadSqlMigrations(dir)).toThrow('INVALID_MIGRATION_FILE');
      rmSync(join(dir, '003_link.sql'));
      writeFileSync(join(dir, 'a.sql'), '');
      expect(() => loadSqlMigrations(dir)).toThrow('INVALID_MIGRATION_FILE');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('transaction fault handling', () => {
  function fixture() {
    const physical = {};
    const conn = { query: vi.fn().mockResolvedValue([[]]), execute: vi.fn(), release: vi.fn(), destroy: vi.fn(),
      commit: vi.fn(), rollback: vi.fn(), connection: physical };
    const pool = { getConnection: vi.fn(async () => ({ ...conn })), end: vi.fn().mockResolvedValue(undefined) };
    vi.mocked(mysql.createPool).mockReturnValueOnce(pool as unknown as mysql.Pool);
    return { pool, conn, client: createRoleMysqlClient('control', shared) };
  }

  it('holds one session through advisory work and unlocks before returning it', async () => {
    const { pool, conn, client } = fixture();
    conn.execute.mockResolvedValueOnce([[{ locked: 1 }]]).mockResolvedValueOnce([[{ released: 1 }]]);
    const work = vi.fn(async () => {
      expect(conn.execute).toHaveBeenCalledOnce();
      expect(conn.release).not.toHaveBeenCalled();
      return 42;
    });
    await expect(client.withAdvisoryLock('shared', work)).resolves.toBe(42);
    expect(work).toHaveBeenCalledOnce();
    expect(pool.getConnection).toHaveBeenCalledOnce();
    const key = conn.execute.mock.calls[0][1][0];
    expect(key).toMatch(/^detent:[a-f0-9]{56}$/);
    expect(conn.execute.mock.calls).toEqual([
      ['SELECT GET_LOCK(?, ?) AS locked', [key, 3]], ['SELECT RELEASE_LOCK(?) AS released', [key]],
    ]);
    expect(conn.execute.mock.invocationCallOrder[1]).toBeLessThan(conn.release.mock.invocationCallOrder[0]);
    expect(conn.release).toHaveBeenCalledOnce();
    expect(conn.destroy).not.toHaveBeenCalled();
    await client.close();
  });

  it('returns the session without running work on an advisory lock timeout', async () => {
    const { conn, client } = fixture();
    conn.execute.mockResolvedValueOnce([[{ locked: 0 }]]);
    const work = vi.fn();
    await expect(client.withAdvisoryLock('shared', work, { timeoutSeconds: 0 }))
      .rejects.toMatchObject({ kind: 'LOCK_WAIT_TIMEOUT' });
    expect(conn.execute).toHaveBeenCalledOnce();
    expect(conn.execute.mock.calls[0][1][1]).toBe(0);
    expect(work).not.toHaveBeenCalled();
    expect(conn.release).toHaveBeenCalledOnce();
    expect(conn.destroy).not.toHaveBeenCalled();
    await client.close();
  });

  it.each([null, undefined, 'disconnect'])('discards a session after uncertain GET_LOCK (%s)', async locked => {
    const { conn, client } = fixture();
    if (locked === 'disconnect') conn.execute.mockRejectedValueOnce({ code: 'ECONNRESET' });
    else conn.execute.mockResolvedValueOnce([[{ locked }]]);
    const work = vi.fn();
    await expect(client.withAdvisoryLock('shared', work)).rejects.toMatchObject({ kind: 'UNAVAILABLE' });
    expect(work).not.toHaveBeenCalled();
    expect(conn.destroy).toHaveBeenCalledOnce();
    expect(conn.release).not.toHaveBeenCalled();
    await client.close();
  });

  it.each([0, null, 'disconnect'])('discards a session after uncertain RELEASE_LOCK (%s)', async released => {
    const { conn, client } = fixture();
    conn.execute.mockResolvedValueOnce([[{ locked: 1 }]]);
    if (released === 'disconnect') conn.execute.mockRejectedValueOnce({ code: 'EPIPE' });
    else conn.execute.mockResolvedValueOnce([[{ released }]]);
    await expect(client.withAdvisoryLock('shared', async () => 'done')).resolves.toBe('done');
    expect(conn.destroy).toHaveBeenCalledOnce();
    expect(conn.release).not.toHaveBeenCalled();
    await client.close();
  });

  it('rejects invalid advisory locks before checkout', async () => {
    const { pool, client } = fixture();
    const work = vi.fn();
    for (const name of ['', '  ', '\ud800', 1 as unknown as string])
      await expect(client.withAdvisoryLock(name, work)).rejects.toThrow('INVALID_ADVISORY_LOCK_NAME');
    for (const timeoutSeconds of [-1, 0.5, 3601, NaN, Infinity])
      await expect(client.withAdvisoryLock('shared', work, { timeoutSeconds })).rejects.toThrow('INVALID_ADVISORY_LOCK_TIMEOUT');
    expect(pool.getConnection).not.toHaveBeenCalled();
    await client.close();
  });

  it('does not run caller work or release a partially initialized connection', async () => {
    const { conn, client } = fixture();
    conn.query.mockResolvedValueOnce([[]]).mockRejectedValueOnce({ code: 'ECONNRESET' });
    const work = vi.fn();
    await expect(client.transaction(work)).rejects.toMatchObject({ kind: 'UNAVAILABLE' });
    expect(work).not.toHaveBeenCalled();
    expect(conn.destroy).toHaveBeenCalledOnce();
    expect(conn.release).not.toHaveBeenCalled();
    await client.close();
  });

  it('retries a driver lock timeout after rollback and commits the next result once', async () => {
    const { conn, client } = fixture();
    conn.execute.mockRejectedValueOnce({ errno: 1205 })
      .mockResolvedValueOnce([{ affectedRows: 1, changedRows: 0, insertId: '9007199254740993' }]);
    const result = await client.transaction(tx => tx.execute('INSERT INTO items (n) VALUES (?)', [1]), { retries: 1 });
    expect(result).toEqual({ affectedRows: 1, changedRows: 0, insertId: 9007199254740993n });
    expect(conn.rollback).toHaveBeenCalledOnce();
    expect(conn.commit).toHaveBeenCalledOnce();
    expect(conn.rollback).toHaveBeenCalledBefore(conn.commit);
    expect(conn.release).toHaveBeenCalledTimes(2);
    await client.close();
  });

  it('initializes once per physical connection and bounds retries after rollback', async () => {
    const { conn, client } = fixture();
    const work = vi.fn().mockRejectedValue(new StorageError('DEADLOCK'));
    await expect(client.transaction(work, { retries: 1 })).rejects.toMatchObject({ kind: 'DEADLOCK' });
    expect(work).toHaveBeenCalledTimes(2);
    expect(conn.rollback).toHaveBeenCalledTimes(2);
    expect(conn.release).toHaveBeenCalledTimes(2);
    expect(conn.query.mock.calls.filter(([sql]) => sql.startsWith('SET SESSION'))).toHaveLength(1);
    expect(conn.commit).not.toHaveBeenCalled();
    await client.close();
  });

  it('discards a connection after failed rollback without retrying', async () => {
    const { conn, client } = fixture();
    conn.rollback.mockRejectedValue({ code: 'EPIPE' });
    const error = new StorageError('LOCK_WAIT_TIMEOUT');
    const work = vi.fn().mockRejectedValue(error);
    await expect(client.transaction(work, { retries: 1 })).rejects.toBe(error);
    expect(work).toHaveBeenCalledTimes(1);
    expect(conn.destroy).toHaveBeenCalledOnce();
    expect(conn.release).not.toHaveBeenCalled();
    await client.close();
  });

  it('never retries or rolls back a lost commit', async () => {
    const { conn, client } = fixture();
    conn.commit.mockRejectedValue({ code: 'ECONNRESET' });
    const work = vi.fn().mockResolvedValue(1);
    await expect(client.transaction(work, { retries: 3 })).rejects.toMatchObject({ kind: 'AMBIGUOUS_COMMIT' });
    expect(work).toHaveBeenCalledOnce();
    expect(conn.rollback).not.toHaveBeenCalled();
    expect(conn.destroy).toHaveBeenCalledOnce();
    expect(conn.release).not.toHaveBeenCalled();
    await client.close();
  });
});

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
