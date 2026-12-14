import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLEARINGHOUSE_MIGRATIONS_DIR } from '../clearinghouse/src/migrations.js';
import { EFFECTS_MIGRATIONS_DIR } from '../effects/src/migrations.js';
import { GITLAB_MIGRATIONS_DIR } from '../gitlab/src/migrations.js';
import { RUNTIME_MIGRATIONS_DIR } from '../runtime/src/migrations.js';
import { applyMigrations, createRoleMysqlClient, loadSqlMigrations, type StorageRole } from '../storage/src/index.js';

const DOMAINS = [
  { domain: 'effects', dir: EFFECTS_MIGRATIONS_DIR },
  { domain: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR },
  { domain: 'gitlab', dir: GITLAB_MIGRATIONS_DIR },
  { domain: 'runtime', dir: RUNTIME_MIGRATIONS_DIR },
] as const;

const ROLES: readonly StorageRole[] = ['control', 'clearinghouse', 'kill_switch', 'egress'];

function parseArgs(argv: readonly string[]) {
  let domain: string | undefined;
  let role: StorageRole = 'control';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--domain' && argv[i + 1]) domain = argv[++i];
    else if (arg === '--role' && argv[i + 1]) {
      const value = argv[++i] as StorageRole;
      if (!ROLES.includes(value)) throw Error('INVALID_STORAGE_ROLE');
      role = value;
    } else throw Error('INVALID_MIGRATE_ARG');
  }
  const selected = domain ? DOMAINS.filter(d => d.domain === domain) : [...DOMAINS];
  if (!selected.length) throw Error('UNKNOWN_MIGRATION_DOMAIN');
  return { role, selected };
}

async function main() {
  const { role, selected } = parseArgs(process.argv.slice(2));
  const client = createRoleMysqlClient(role, process.env);
  try {
    const summary: Record<string, string[]> = {};
    for (const entry of selected) {
      summary[entry.domain] = await applyMigrations(client, entry.domain, loadSqlMigrations(entry.dir));
    }
    console.log(JSON.stringify({ ok: true, role, applied: summary }));
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
