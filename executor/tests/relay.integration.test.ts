import { expect, it } from 'vitest';
import { loadSqlMigrations } from '../../storage/src/index.ts';
import { createTestDatabase } from '../../storage/tests/mysql-harness.ts';
import { RELAY_MIGRATIONS_DIR } from '../relay/migrations.ts';
const migrations = [{ domain: 'relay', dir: RELAY_MIGRATIONS_DIR }];
const identity = { permissionDomain: 'team', originChannel: 'im', originProjectId: 'app', originTopic: 'topic',
  threadScope: 'thread', speakerId: 'alice', audience: 'internal', internal: false, sessionId: 'session' } as const;
const scope = { permissionDomain: identity.permissionDomain, channels: [identity.originChannel] };
const start = '2026-01-02T12:00:00.000Z';
const next = '2026-01-02T12:00:01.000Z';

it('loads one fresh ten-table schema and checks all SQL statement boundaries', () => {
  const files = loadSqlMigrations(RELAY_MIGRATIONS_DIR);
  expect(files.map(f => f.id)).toEqual(['001_init']);
  expect(files[0].statements).toHaveLength(10);
  for (const sql of files[0].statements) {
    expect(sql).toMatch(/^CREATE TABLE \w+ \([\s\S]+\) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin$/);
    expect(sql).not.toMatch(/ALTER\s+TABLE|,\s*\)/i);
    expect(sql.split('(')).toHaveLength(sql.split(')').length);
  }
});

