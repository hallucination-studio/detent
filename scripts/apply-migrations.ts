import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { applyMigrations, createRoleMysqlClient, loadSqlMigrations } from '../storage/src/index.js';

const roles = { clearinghouse: 'clearinghouse', effects: 'kill_switch', executor: 'control' } as const;
// Both scripts/ and dist/scripts/ use the SQL shipped at the package root.
const parent = dirname(import.meta.dirname);
const packageRoot = basename(parent) === 'dist' ? dirname(parent) : parent;

export function loadInitialSchema(domain?: string, role?: string, root = packageRoot) {
  if (domain !== 'clearinghouse' && domain !== 'effects' && domain !== 'executor') throw Error('UNKNOWN_MIGRATION_DOMAIN');
  if (role !== roles[domain]) throw Error('INVALID_STORAGE_ROLE');
  const dir = join(root, domain, 'migrations');
  if (!existsSync(join(dir, '001_init.sql'))) throw Error('MISSING_INITIAL_SCHEMA: ' + domain + '/migrations/001_init.sql');
  let migrations;
  try { migrations = loadSqlMigrations(dir); }
  catch (error) {
    if (error instanceof Error && error.message === 'INVALID_MIGRATION_FILE') throw Error('INVALID_INITIAL_SCHEMA: ' + domain);
    throw error;
  }
  if (!migrations.length || migrations[0].id !== '001_init' || migrations.some(({ id, statements }, i) =>
    !statements.length || !/^\d{3}_[a-z0-9_]+$/.test(id) || Number(id.slice(0, 3)) !== i + 1))
    throw Error('INVALID_INITIAL_SCHEMA: ' + domain);
  return { domain, role: roles[domain], migrations };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { domain: { type: 'string' }, role: { type: 'string' } } });
  const { domain, role, migrations } = loadInitialSchema(values.domain, values.role);
  const client = createRoleMysqlClient(role);
  try {
    const applied = await applyMigrations(client, domain, migrations);
    console.log(JSON.stringify({ ok: true, role, applied: { [domain]: applied } }));
  } finally {
    await client.close();
  }
}
