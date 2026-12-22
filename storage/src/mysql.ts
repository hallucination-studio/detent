import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createPool, type ExecuteValues, type Pool, type PoolConnection, type ResultSetHeader,
  type RowDataPacket } from 'mysql2/promise';
import { fromMysqlUtcDatetime, safeNumber, unsignedBigInt } from './codecs.js';
import { resolveMysqlConfig, type MysqlRoleConfig, type StorageRole } from './config.js';
import { classifyMysqlError, isRetryableLockError, StorageError } from './errors.js';

export interface SqlExecResult {
  affectedRows: number;
  changedRows: number;
  insertId: bigint;
}

export interface MysqlExecutor {
  query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  execute(sql: string, params?: readonly unknown[]): Promise<SqlExecResult>;
}

export type TransactionOptions = { readOnly?: boolean; retries?: number; serializable?: boolean };

class ConnectionExecutor implements MysqlExecutor {
  constructor(private connection?: PoolConnection) {}

  invalidate() {
    this.connection = undefined;
  }

  private async run<T extends RowDataPacket[] | ResultSetHeader>(sql: string, params?: readonly unknown[]) {
    if (!this.connection) throw new StorageError('UNAVAILABLE');
    try {
      // Some DDL is only available through the text protocol. Always bind supplied parameters.
      const [result] = params?.length
        ? await this.connection.execute<T>(sql, params as ExecuteValues[])
        : await this.connection.query<T>(sql);
      return result;
    } catch (error) {
      throw classifyMysqlError(error);
    }
  }

  async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    return await this.run<RowDataPacket[]>(sql, params) as T[];
  }

  async execute(sql: string, params?: readonly unknown[]): Promise<SqlExecResult> {
    const result = await this.run<ResultSetHeader>(sql, params);
    return {
      affectedRows: safeNumber(result.affectedRows),
      changedRows: safeNumber(result.changedRows),
      insertId: unsignedBigInt(result.insertId),
    };
  }
}

export class MysqlClient implements MysqlExecutor {
  private readonly pool: Pool;
  private readonly database: string;
  private readonly initialized = new WeakSet<PoolConnection>();
  private readonly lockWaitTimeout: number;
  private closing?: Promise<void>;

  constructor(config: MysqlRoleConfig) {
    const { host, port, user, password, database, connectionLimit, ssl } = config;
    this.database = database;
    this.lockWaitTimeout = config.lockWaitTimeoutSeconds;
    this.pool = createPool({
      host, port, user, password, database, connectionLimit, ssl,
      waitForConnections: true, queueLimit: config.queueLimit ?? connectionLimit * 2, connectTimeout: config.connectTimeoutMs,
      enableKeepAlive: true, supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: false,
      dateStrings: true, timezone: 'Z', charset: 'utf8mb4', multipleStatements: false,
    });
  }

  get closed(): boolean {
    return this.closing !== undefined;
  }

  close(): Promise<void> {
    return this.closing ??= this.pool.end().catch(error => { throw classifyMysqlError(error); });
  }

  private async checkout(): Promise<PoolConnection> {
    if (this.closed) throw new StorageError('UNAVAILABLE');
    let conn: PoolConnection | undefined;
    try {
      conn = await this.pool.getConnection();
      // mysql2 wraps the same physical connection in a fresh promise facade on each checkout.
      const physical = conn.connection as PoolConnection;
      if (!this.initialized.has(physical)) {
        await conn.query(
          "SET SESSION time_zone = '+00:00', transaction_isolation = 'READ-COMMITTED', sql_mode = 'STRICT_ALL_TABLES,ONLY_FULL_GROUP_BY,NO_ZERO_DATE,NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', innodb_lock_wait_timeout = ?",
          [this.lockWaitTimeout]);
        this.initialized.add(physical);
      }
      return conn;
    } catch (error) {
      conn?.destroy();
      throw classifyMysqlError(error);
    }
  }

  private async withConnection<T>(work: (conn: PoolConnection) => Promise<T>): Promise<T> {
    const conn = await this.checkout();
    try {
      return await work(conn);
    } catch (error) {
      throw classifyMysqlError(error);
    } finally {
      conn.release();
    }
  }

  query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    return this.withConnection(conn => new ConnectionExecutor(conn).query<T>(sql, params));
  }

  execute(sql: string, params?: readonly unknown[]): Promise<SqlExecResult> {
    return this.withConnection(conn => new ConnectionExecutor(conn).execute(sql, params));
  }

  async utcNow(): Promise<string> {
    const [row] = await this.query('SELECT UTC_TIMESTAMP(3) AS now_utc');
    return fromMysqlUtcDatetime(row.now_utc);
  }

  async ping(): Promise<boolean> {
    await this.withConnection(conn => conn.ping());
    return true;
  }

  async withAdvisoryLock<T>(name: string, work: (executor: MysqlExecutor) => Promise<T>,
    options: { timeoutSeconds?: number } = {}): Promise<T> {
    if (typeof name !== 'string' || !name.trim().length || !name.isWellFormed())
      throw Error('INVALID_ADVISORY_LOCK_NAME');
    const timeoutSeconds = options.timeoutSeconds ?? this.lockWaitTimeout;
    if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 0 || timeoutSeconds > 3600)
      throw Error('INVALID_ADVISORY_LOCK_TIMEOUT');
    const lockKey = 'detent:' + createHash('sha256').update(JSON.stringify([this.database, name])).digest('hex').slice(0, 56);
    // MySQL named locks are reentrant per session. Keep this session checked out until release is certain.
    const conn = await this.checkout();
    const lockExec = new ConnectionExecutor(conn);
    let acquired = false;
    let destroyed = false;
    try {
      try {
        const [rows] = await conn.execute<RowDataPacket[]>('SELECT GET_LOCK(?, ?) AS locked', [lockKey, timeoutSeconds]);
        const locked = rows[0]?.locked;
        if (locked === null || locked === undefined) throw new StorageError('UNAVAILABLE');
        if (Number(locked) !== 1) throw new StorageError('LOCK_WAIT_TIMEOUT');
        acquired = true;
      } catch (error) {
        const failure = classifyMysqlError(error);
        if (failure.kind !== 'LOCK_WAIT_TIMEOUT') {
          destroyed = true;
          conn.destroy();
        }
        throw failure;
      }
      return await work(lockExec);
    } finally {
      lockExec.invalidate();
      if (acquired) {
        try {
          const [rows] = await conn.execute<RowDataPacket[]>('SELECT RELEASE_LOCK(?) AS released', [lockKey]);
          if (Number(rows[0]?.released) !== 1) destroyed = true;
        } catch {
          destroyed = true;
        }
        if (destroyed) conn.destroy();
      }
      if (!destroyed) conn.release();
    }
  }

  async transaction<T>(fn: (tx: MysqlExecutor) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
    if (this.closed) throw new StorageError('UNAVAILABLE');
    const retries = options.retries ?? 0;
    if (!Number.isSafeInteger(retries) || retries < 0) throw Error('INVALID_TRANSACTION_RETRIES');
    for (let attempt = 0; ; attempt++) {
      const conn = await this.checkout();
      const tx = new ConnectionExecutor(conn);
      let destroyed = false;
      let retryDelayMs = 0;
      try {
        try {
          if (options.serializable) await conn.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
          await conn.query(options.readOnly ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION');
        } catch (error) {
          destroyed = true;
          conn.destroy();
          throw classifyMysqlError(error);
        }

        let result: T;
        try {
          result = await fn(tx);
        } catch (error) {
          tx.invalidate();
          try {
            await conn.rollback();
          } catch {
            destroyed = true;
            conn.destroy();
            throw error;
          }
          if (attempt < retries && isRetryableLockError(error)) {
            retryDelayMs = Math.min(500, 15 * 2 ** attempt) + Math.floor(Math.random() * 25);
            continue;
          }
          throw error;
        }

        tx.invalidate();
        try {
          await conn.commit();
        } catch (error) {
          destroyed = true;
          conn.destroy();
          throw classifyMysqlError(error, 'commit');
        }
        return result;
      } finally {
        if (!destroyed) conn.release();
        if (retryDelayMs) await delay(retryDelayMs);
      }
    }
  }
}

export function createMysqlClient(config: MysqlRoleConfig): MysqlClient {
  return new MysqlClient(config);
}

export function createRoleMysqlClient(role: StorageRole, env?: NodeJS.ProcessEnv): MysqlClient {
  return createMysqlClient(resolveMysqlConfig(role, env));
}
