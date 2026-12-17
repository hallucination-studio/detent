import { parseArgs } from 'node:util';
import { CLEARINGHOUSE_MIGRATIONS_DIR } from '../clearinghouse/src/migrations.js';
import { EFFECTS_MIGRATIONS_DIR } from '../effects/src/migrations.js';
import { RELAY_MIGRATIONS_DIR } from '../executor/relay/migrations.ts';
import { applyMigrations, createRoleMysqlClient, loadSqlMigrations } from '../storage/src/index.js';

const { values: { domain, role } } = parseArgs({
  options: { domain: { type: 'string' }, role: { type: 'string' } },
});
const domains = {
  clearinghouse: { role: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR },
  effects: { role: 'kill_switch', dir: EFFECTS_MIGRATIONS_DIR },
  relay: { role: 'control', dir: RELAY_MIGRATIONS_DIR },
} as const;
if (domain !== 'clearinghouse' && domain !== 'effects' && domain !== 'relay') throw Error('UNKNOWN_MIGRATION_DOMAIN');
const { role: expectedRole, dir } = domains[domain];
if (role !== expectedRole) throw Error('INVALID_STORAGE_ROLE');

const client = createRoleMysqlClient(role);
try {
  const applied = await applyMigrations(client, domain, loadSqlMigrations(dir));
  console.log(JSON.stringify({ ok: true, role, applied: { [domain]: applied } }));
} finally {
  await client.close();
}
