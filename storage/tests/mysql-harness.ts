import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createConnection, type Connection, type RowDataPacket } from 'mysql2/promise';
import { applyMigrations, createMysqlClient, loadSqlMigrations, resolveMysqlConfig,
  type MysqlClient, type MysqlRoleConfig, type SqlMigration } from '../src/index.js';

type TestMigrations = { domain: string; dir?: string; migrations?: readonly SqlMigration[] };
type Database = {
  admin: Connection;
  config: MysqlRoleConfig;
  tables: string[];
  primary: MysqlClient;
  peer?: MysqlClient;
  extraClients: MysqlClient[];
  busy: boolean;
};

// Concurrent tests in a worker need separate databases even when their schemas match.
const pool = new Map<string, Set<Database>>();

async function inspect(admin: Connection) {
  const [rows] = await admin.query<RowDataPacket[]>(`SELECT t.TABLE_NAME AS child, k.REFERENCED_TABLE_NAME AS parent
    FROM information_schema.TABLES t LEFT JOIN information_schema.KEY_COLUMN_USAGE k
      ON t.TABLE_SCHEMA=k.TABLE_SCHEMA AND t.TABLE_NAME=k.TABLE_NAME AND k.REFERENCED_TABLE_NAME IS NOT NULL
    WHERE t.TABLE_SCHEMA=DATABASE() AND t.TABLE_NAME <> 'detent_schema_migrations'`);
  const dependencies = new Map<string, Set<string>>();
  for (const { child, parent } of rows) {
    if (!/^[a-zA-Z0-9_]+$/.test(child)) throw Error('INVALID_TEST_TABLE');
    if (!dependencies.has(child)) dependencies.set(child, new Set());
    if (parent) dependencies.get(child)!.add(parent);
  }
  const tables: string[] = [];
  while (dependencies.size) {
    const size = dependencies.size;
    for (const [name, parents] of dependencies) {
      if ([...parents].some(parent => dependencies.has(parent))) continue;
      dependencies.delete(name);
      tables.push(name);
    }
    if (size === dependencies.size) throw Error('CYCLIC_TEST_TABLES');
  }
  return tables.reverse();
}

async function reset({ admin, tables }: Database) {
  await admin.beginTransaction();
  try {
    const statements: string[] = [];
    for (const table of tables) {
      if (table === 'ledger_heads') {
        statements.push("DELETE FROM ledger_heads WHERE resource_scope <> X''");
        statements.push(`UPDATE ledger_heads SET fencing_epoch=0,receipt_seq=0,exception_seq=0,checkpoint_seq=0,
          receipt_chain_digest=NULL,exception_chain_digest=NULL,checkpoint_digest=NULL,
          checkpoint_receipt_seq=0,checkpoint_exception_seq=0 WHERE resource_scope=X''`);
      } else statements.push('DELETE FROM `' + table + '`');
    }
    if (statements.length > 0) await admin.query(statements.join('; '));
    // Pooled schemas are inspected after migration. Tests that change tables must use isolated databases.
    const counts = tables.map(name => 'SELECT COUNT(*) AS cnt FROM `' + name + '`');
    const genesis = tables.includes('ledger_heads');
    const [rows] = await admin.query<RowDataPacket[]>(`SELECT SUM(cnt) AS total,
      ${genesis ? "(SELECT COUNT(*) FROM ledger_heads WHERE resource_scope=X'')" : '0'} AS heads
      FROM (${counts.join(' UNION ALL ') || 'SELECT 0 AS cnt'}) AS totals`);
    if (Number(rows[0].total) !== Number(genesis) || rows[0].heads !== Number(genesis))
      throw Error('TEST_RESET_INCOMPLETE');
    await admin.commit();
  } catch (error) {
    await admin.rollback().catch(() => undefined);
    throw error;
  }
}

function connect(config: MysqlRoleConfig) {
  const { host, port, user, password, ssl, connectTimeoutMs } = config;
  return createConnection({ host, port, user, password, ssl, connectTimeout: connectTimeoutMs, multipleStatements: true });
}

async function drop({ admin, config }: Pick<Database, 'admin' | 'config'>) {
  const sql = 'DROP DATABASE IF EXISTS `' + config.database + '`';
  try {
    await admin.query(sql);
  } catch {
    const fresh = await connect(config);
    try { await fresh.query(sql); } finally { await fresh.end(); }
  } finally { await admin.end(); }
}

async function allocate(base: MysqlRoleConfig, groups: { domain: string; entries: readonly SqlMigration[] }[], pooled: boolean) {
  const database = 'detent_test_' + randomBytes(6).toString('hex');
  if (!/^detent_test_[a-f0-9]{12,24}$/.test(database) || database === base.database.toLowerCase() ||
      database === process.env.MYSQL_DATABASE?.toLowerCase()) throw Error('INVALID_TEST_DATABASE');
  const config = { ...base, database, connectionLimit: Math.min(base.connectionLimit, 2),
    connectTimeoutMs: Math.max(base.connectTimeoutMs, 10_000) };
  const admin = await connect(config);
  let primary: MysqlClient | undefined;
  let created = false;
  try {
    await admin.query('CREATE DATABASE `' + database + '` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin');
    created = true;
    primary = createMysqlClient(config);
    const db: Database = { admin, config, primary, extraClients: [], tables: [], busy: true };
    for (const group of groups) await applyMigrations(primary, group.domain, group.entries);
    if (pooled) {
      await admin.query('USE `' + database + '`');
      db.tables = await inspect(admin);
    }
    return db;
  } catch (error) {
    await primary?.close().catch(() => undefined);
    if (created) await drop({ admin, config });
    else await admin.end();
    throw error;
  }
}

async function closeClients(clients: MysqlClient[]) {
  const results = await Promise.allSettled(clients.map(async client => client.close()));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

function closeExtraClients(db: Database) {
  return closeClients(db.extraClients.splice(0));
}

async function closeAndDrop(db: Database) {
  const clients = [db.primary, ...db.extraClients.splice(0)];
  if (db.peer) clients.push(db.peer);
  try { await closeClients(clients); }
  finally { await drop(db); }
}

export async function disposeTestDatabases() {
  const entries = [...pool.values()].flatMap(slots => [...slots]);
  pool.clear();
  const results = await Promise.allSettled(entries.map(closeAndDrop));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

export async function createTestDatabase(migrations: readonly TestMigrations[] = [], options: { isolated?: boolean } = {}) {
  if (!process.env.MYSQL_HOST && existsSync('.env')) process.loadEnvFile('.env');
  const base = resolveMysqlConfig('control');
  const groups = migrations.map(({ domain, dir, migrations }) => {
    const entries = migrations ?? (dir && loadSqlMigrations(dir));
    if (!entries) throw Error('MISSING_TEST_MIGRATIONS');
    return { domain, entries };
  });
  const key = createHash('sha256').update(JSON.stringify([base, groups.map(g => [g.domain,
    g.entries.map(m => [m.id, m.statements])]).sort()])).digest('hex');
  // Standalone tools have no worker teardown.
  const pooled = !!process.env.VITEST_POOL_ID && !options.isolated;
  if (pooled && !pool.has(key)) pool.set(key, new Set());
  const slots = pooled ? pool.get(key) : undefined;
  const cached = slots && [...slots].find(entry => !entry.busy);
  let db: Database;
  if (cached) {
    db = cached;
    db.busy = true;
  } else {
    db = await allocate(base, groups, pooled);
    slots?.add(db);
  }
  if (db.primary.closed) db.primary = createMysqlClient(db.config);
  const { database } = db.config;
  let closing: Promise<void> | undefined;
  function createClient(overrides: Partial<MysqlRoleConfig> = {}) {
    if (closing) throw Error('TEST_DATABASE_CLOSED');
    const client = createMysqlClient({ ...db.config, ...overrides, database });
    db.extraClients.push(client);
    return client;
  }
  async function cleanup() {
    if (!pooled) return closeAndDrop(db);
    try {
      await closeExtraClients(db);
      await reset(db);
      db.busy = false;
    } catch (error) {
      slots?.delete(db);
      await closeAndDrop(db);
      throw error;
    }
  }
  return {
    database, config: structuredClone(db.config), client: db.primary,
    get peer() {
      if (closing) throw Error('TEST_DATABASE_CLOSED');
      if (!db.peer || db.peer.closed) db.peer = createMysqlClient(db.config);
      return db.peer;
    },
    createClient, close: () => closing ??= cleanup(),
  };
}
