import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createConnection } from 'mysql2/promise';
import { applyMigrations, createMysqlClient, loadSqlMigrations, resolveMysqlConfig,
  type MysqlClient, type MysqlRoleConfig, type SqlMigration } from '../src/index.js';

type TestMigrations = { domain: string; dir?: string; migrations?: readonly SqlMigration[] };

export async function createTestDatabase(migrations: readonly TestMigrations[] = []) {
  if (!process.env.MYSQL_HOST && existsSync('.env')) process.loadEnvFile('.env');
  const base = resolveMysqlConfig('control');
  const database = 'detent_test_' + randomBytes(6).toString('hex');
  if (!/^detent_test_[a-f0-9]{12,24}$/.test(database) || database === base.database.toLowerCase() ||
      database === process.env.MYSQL_DATABASE?.toLowerCase()) throw Error('INVALID_TEST_DATABASE');

  const connectTimeoutMs = Math.max(base.connectTimeoutMs, 10_000);
  const { host, port, user, password, ssl } = base;
  const admin = await createConnection({ host, port, user, password, ssl, connectTimeout: connectTimeoutMs });
  const config = { ...base, database, connectTimeoutMs };
  const clients: MysqlClient[] = [];
  let created = false;
  let closing: Promise<void> | undefined;
  function createClient(overrides: Partial<MysqlRoleConfig> = {}) {
    if (closing) throw Error('TEST_DATABASE_CLOSED');
    const client = createMysqlClient({ ...config, ...overrides, database });
    clients.push(client);
    return client;
  }
  async function cleanup() {
    try {
      const results = await Promise.allSettled(clients.map(client => client.close()));
      if (created) await admin.query('DROP DATABASE `' + database + '`');
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } finally {
      await admin.end();
    }
  }
  function close() {
    return closing ??= cleanup();
  }

  try {
    await admin.query('CREATE DATABASE `' + database + '` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin');
    created = true;
    const client = createClient();
    for (const group of migrations) {
      const entries = group.migrations ?? (group.dir && loadSqlMigrations(group.dir));
      if (!entries) throw Error('MISSING_TEST_MIGRATIONS');
      await applyMigrations(client, group.domain, entries);
    }
    return { database, config, client, createClient, close };
  } catch (error) {
    await close();
    throw error;
  }
}
