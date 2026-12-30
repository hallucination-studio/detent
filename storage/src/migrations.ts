import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { decodeUtf8, encodeUtf8 } from './codecs.js';
import type { MysqlClient } from './mysql.js';

export type SqlMigration = { id: string; statements: readonly string[] };

export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let statement = '';
  let quote = '';
  function flush() {
    const text = statement.trim();
    if (text) statements.push(text);
    statement = '';
  }
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    const next = sql[i + 1];
    if (quote) {
      statement += char;
      if (char === '\\' && quote !== '`' && next !== undefined) statement += sql[++i];
      else if (char === quote && next === quote) statement += sql[++i];
      else if (char === quote) quote = '';
    } else if (char === "'" || char === '"' || char === '`') {
      quote = char;
      statement += char;
    } else if (char === ';') {
      flush();
    } else if ((char === '-' && next === '-' && /\s/.test(sql[i + 2] ?? ' ')) || char === '#') {
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++;
      statement += ' ';
    } else if (char === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) throw Error('INVALID_MIGRATION_SQL');
      statement += sql[i + 2] === '!' || sql[i + 2] === '+' ? sql.slice(i, end + 2) : ' ';
      i = end + 1;
    } else {
      if ((char === 'D' || char === 'd') && /^DELIMITER\s+\S/i.test(sql.slice(i)) && !statement.trim())
        throw Error('UNSUPPORTED_MIGRATION_DELIMITER');
      statement += char;
    }
  }
  if (quote) throw Error('INVALID_MIGRATION_SQL');
  flush();
  return statements;
}

export function loadSqlMigrations(dir: string): SqlMigration[] {
  if (!lstatSync(dir).isDirectory()) throw Error('INVALID_MIGRATION_DIRECTORY');
  return readdirSync(dir).filter(name => name.endsWith('.sql')).sort().map(name => {
    const path = join(dir, name);
    if (!/^[0-9]{3}_[a-z0-9_]+\.sql$/.test(name) || !lstatSync(path).isFile())
      throw Error('INVALID_MIGRATION_FILE');
    return { id: name.slice(0, -4), statements: splitSqlStatements(decodeUtf8(readFileSync(path))) };
  });
}

export async function applyMigrations(client: MysqlClient, domain: string,
  migrations: readonly SqlMigration[]): Promise<string[]> {
  return client.withAdvisoryLock('detent:migrate:' + domain, async tx => {
    const exec = tx ?? client;
    const key = encodeUtf8(domain, 64);
    await exec.execute(`CREATE TABLE IF NOT EXISTS detent_schema_migrations (
      domain VARBINARY(64) NOT NULL,
      migration_id VARBINARY(128) NOT NULL,
      applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (domain, migration_id)
    )`);
    const rows = await exec.query('SELECT migration_id FROM detent_schema_migrations WHERE domain = ?', [key]);
    const applied = new Set(rows.map(row => decodeUtf8(row.migration_id)));
    const added: string[] = [];
    for (const { id, statements } of migrations) {
      if (applied.has(id)) continue;
      const encoded = encodeUtf8(id, 128);
      for (const statement of statements) await exec.execute(statement);
      await exec.execute('INSERT INTO detent_schema_migrations (domain, migration_id) VALUES (?, ?)', [key, encoded]);
      applied.add(id);
      added.push(id);
    }
    return added;
  });
}

const packageRoot = (() => {
  const candidate = dirname(dirname(import.meta.dirname));
  return basename(candidate) === 'dist' ? dirname(candidate) : candidate;
})();

function isMissingMigrationsTable(error: unknown): boolean {
  const err = error as { errno?: number; code?: string; cause?: { errno?: number; code?: string } } | null;
  const code = err?.code ?? err?.cause?.code;
  const errno = err?.errno ?? err?.cause?.errno;
  return errno === 1146 || code === 'ER_NO_SUCH_TABLE';
}

export async function assertDomainMigrated(client: MysqlClient, domain: 'clearinghouse' | 'effects' | 'executor',
  root = packageRoot): Promise<void> {
  const migrations = loadSqlMigrations(join(root, domain, 'migrations'));
  let rows: Record<string, unknown>[];
  try {
    rows = await client.query('SELECT migration_id FROM detent_schema_migrations WHERE domain = ?',
      [encodeUtf8(domain, 64)]);
  } catch (error) {
    if (isMissingMigrationsTable(error))
      throw Error('MIGRATION_REQUIRED: ' + domain + ' (run npm run db:migrate)', { cause: error });
    throw error;
  }
  const applied = new Set(rows.map(row => decodeUtf8(row.migration_id)));
  const missing = migrations.map(m => m.id).filter(id => !applied.has(id));
  if (missing.length)
    throw Error('MIGRATION_REQUIRED: ' + domain + ' (' + missing.join(', ') + ')');
}
