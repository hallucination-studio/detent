import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as mysql from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_JSON_PAYLOAD_BYTES, MAX_TEXT_ID_BYTES, StorageError, applyMigrations, assertDomainMigrated, assertMaxBytes,
  classifyMysqlError, createRoleMysqlClient, decodeHexDigest, decodeUtf8, decodeUuid,
  encodeHexDigest, encodeJsonBlob, encodeUtf8, encodeUuid, fromMysqlUtcDatetime,
  isAmbiguousCommit, isDuplicateKey, isRetryableLockError, loadSqlMigrations, resolveMysqlConfig,
  safeNumber, splitSqlStatements, toMysqlUtcDatetime, unsignedBigInt,
} from '../src/index.js';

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
  it('uses shared MYSQL_* credentials with CA-less TLS by default and applies role overrides first', () => {
    expect(resolveMysqlConfig('control', shared)).toMatchObject({
      role: 'control', profile: 'development', host: 'db.example', port: 3306, user: 'shared',
      database: 'test-db', connectionLimit: 10, connectTimeoutMs: 3000, lockWaitTimeoutSeconds: 3,
      ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: false },
    });
    expect(resolveMysqlConfig('control', { ...shared, DETENT_STORAGE_PROFILE: 'production' })).toMatchObject({
      role: 'control', profile: 'production', host: 'db.example', port: 3306, user: 'shared',
      database: 'test-db', ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: false },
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

  it('supports optional CA verification and explicit TLS settings while allowing single-DB production', () => {
    const overrides = { ...production, MYSQL_SSL_CA: undefined, DETENT_CONTROL_MYSQL_SSL_REJECT_UNAUTHORIZED: 'false' };
    expect(resolveMysqlConfig('control', { ...overrides, DETENT_CONTROL_MYSQL_HOST: undefined }))
      .toMatchObject({ host: 'db.example', port: 4000, user: 'control', database: 'control_db' });
    expect(() => resolveMysqlConfig('control', { ...shared, MYSQL_HOST: undefined }))
      .toThrow(/^MISSING_STORAGE_CONFIG$/);
    expect(resolveMysqlConfig('control', overrides).ssl).toEqual({ minVersion: 'TLSv1.2', rejectUnauthorized: false });
    const dir = mkdtempSync(join(tmpdir(), 'storage-ca-'));
    try {
      const path = join(dir, 'ca.pem');
      writeFileSync(path, 'test PEM');
      expect(resolveMysqlConfig('control', { ...overrides, DETENT_CONTROL_MYSQL_SSL_CA: path }).ssl)
        .toEqual({ ca: 'test PEM', rejectUnauthorized: false, minVersion: 'TLSv1.2' });
      const verified = resolveMysqlConfig('control', { ...production, DETENT_CONTROL_MYSQL_SSL_CA: path });
      expect(verified).toMatchObject({ host: 'prod.example', port: 4000, user: 'control', database: 'control_db' });
      for (const config of [resolveMysqlConfig('control', { ...shared, MYSQL_SSL_CA: path }),
        verified])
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

  it('preserves MySQL executable comments and hints verbatim as part of their statement', () => {
    const conditional = "/*!80000 SET @s = 'x;y' */";
    const hinted = 'SELECT /*+ MAX_EXECUTION_TIME(1000) */ 1';
    expect(splitSqlStatements(conditional + '; ' + hinted + '; SELECT/* note; */2 /*! + 1 */;'))
      .toEqual([conditional, hinted, 'SELECT 2 /*! + 1 */']);
    for (const prefix of ['/*!80000', '/*+'])
      expect(() => splitSqlStatements('SELECT ' + prefix + ' unfinished;')).toThrow(/^INVALID_MIGRATION_SQL$/);
  });

  it('rejects client delimiter directives only at unquoted statement starts', () => {
    for (const sql of ['  DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$',
      'SELECT 1; /* note */ delimiter //', 'SELECT 1;\r\n  DeLiMiTeR\t;', 'SELECT 1; -- note\nDELIMITER //'])
      expect(() => splitSqlStatements(sql)).toThrow(/^UNSUPPORTED_MIGRATION_DELIMITER$/);
    const quoted = "SELECT 'a\nDELIMITER $$', \"DELIMITER ;\", `DELIMITER //`, delimiter FROM t";
    expect(splitSqlStatements('# DELIMITER $$\n/* DELIMITER // */ ' + quoted + ';')).toEqual([quoted]);
  });

  it('allows delimiter as a column name on continuation lines', () => {
    const create = 'CREATE TABLE t (\n  delimiter VARCHAR(20)\n)';
    const select = 'SELECT\n  delimiter FROM t';
    expect(splitSqlStatements(create + ';\n' + select + ';')).toEqual([create, select]);
    expect(splitSqlStatements('SELECT -- projection\n  delimiter FROM t;'))
      .toEqual([expect.stringMatching(/^SELECT\s+delimiter FROM t$/)]);
    expect(splitSqlStatements('DELIMITER   ')).toEqual(['DELIMITER']);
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
  function fixture(env: NodeJS.ProcessEnv = shared) {
    const physical = {};
    const conn = { query: vi.fn().mockResolvedValue([[]]), execute: vi.fn(), release: vi.fn(), destroy: vi.fn(),
      commit: vi.fn(), rollback: vi.fn(), connection: physical };
    const pool = { getConnection: vi.fn(async () => ({ ...conn })), end: vi.fn().mockResolvedValue(undefined) };
    vi.mocked(mysql.createPool).mockReturnValueOnce(pool as unknown as mysql.Pool);
    return { pool, conn, client: createRoleMysqlClient('control', env) };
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

  it('runs migrations with one checkout and invalidates the lock executor after use', async () => {
    const { pool, conn, client } = fixture({ ...shared, MYSQL_CONNECTION_LIMIT: '1' });
    const result = { affectedRows: 1, changedRows: 0, insertId: 0 };
    conn.query.mockResolvedValue([result]);
    conn.execute.mockResolvedValueOnce([[{ locked: 1 }]]).mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([result]).mockResolvedValueOnce([[{ released: 1 }]]);
    const ddl = 'CREATE TABLE sample (id INT PRIMARY KEY)';
    await expect(applyMigrations(client, 'storage', [{ id: '001_sample', statements: [ddl] }]))
      .resolves.toEqual(['001_sample']);
    expect(pool.getConnection).toHaveBeenCalledOnce();
    expect(conn.query).toHaveBeenCalledWith(ddl);
    expect(conn.release).toHaveBeenCalledOnce();
    conn.execute.mockResolvedValueOnce([[{ locked: 1 }]]).mockResolvedValueOnce([[{ released: 1 }]]);
    const expired = await client.withAdvisoryLock('shared', async tx => tx);
    await expect(expired.query('SELECT 1')).rejects.toMatchObject({ kind: 'UNAVAILABLE' });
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

describe('assertDomainMigrated', () => {
  it('verifies applied migration IDs via SELECT only without running DDL', async () => {
    const query = vi.fn().mockResolvedValue([{ migration_id: Buffer.from('001_init') }]);
    const execute = vi.fn();
    await assertDomainMigrated({ query, execute } as never, 'effects');
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0][0]).toMatch(/^SELECT migration_id FROM detent_schema_migrations /);
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects missing migrations or missing migration table clearly', async () => {
    const query = vi.fn().mockResolvedValueOnce([]);
    await expect(assertDomainMigrated({ query, execute: vi.fn() } as never, 'effects'))
      .rejects.toThrow('MIGRATION_REQUIRED: effects (001_init)');
    query.mockRejectedValueOnce(new StorageError('OTHER', { errno: 1146, code: 'ER_NO_SUCH_TABLE' }));
    await expect(assertDomainMigrated({ query, execute: vi.fn() } as never, 'effects'))
      .rejects.toThrow('MIGRATION_REQUIRED: effects (run npm run db:migrate)');
  });
});
