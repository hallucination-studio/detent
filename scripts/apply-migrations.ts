import { parseArgs } from 'node:util';
import { CLEARINGHOUSE_MIGRATIONS_DIR } from '../clearinghouse/src/migrations.js';
import { EFFECTS_MIGRATIONS_DIR } from '../effects/src/migrations.js';
import { applyMigrations, createRoleMysqlClient, loadSqlMigrations } from '../storage/src/index.js';

const { values: { domain, role } } = parseArgs({
  options: { domain: { type: 'string' }, role: { type: 'string' } },
});
if (domain !== 'clearinghouse' && domain !== 'effects') throw Error('UNKNOWN_MIGRATION_DOMAIN');
const expectedRole = domain === 'effects' ? 'kill_switch' : 'clearinghouse';
if (role !== expectedRole) throw Error('INVALID_STORAGE_ROLE');

const dir = domain === 'effects' ? EFFECTS_MIGRATIONS_DIR : CLEARINGHOUSE_MIGRATIONS_DIR;
const client = createRoleMysqlClient(role);
try {
  const applied = await applyMigrations(client, domain, loadSqlMigrations(dir));
  console.log(JSON.stringify({ ok: true, role, applied: { [domain]: applied } }));
} finally {
  await client.close();
}
