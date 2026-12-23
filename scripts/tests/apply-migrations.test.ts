import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadInitialSchema } from '../apply-migrations.js';

it('loads the shipped ledger and protection schemas without opening a database', () => {
  for (const [domain, role] of [['clearinghouse', 'clearinghouse'], ['effects', 'kill_switch']]) {
    const { migrations } = loadInitialSchema(domain, role);
    expect(migrations).toMatchObject([{ id: '001_init' }]);
    expect(migrations[0].statements[0]).toMatch(/^CREATE TABLE /i);
  }
});

it('checks the domain and role before reading SQL', () => {
  expect(() => loadInitialSchema('../executor', 'control')).toThrow('UNKNOWN_MIGRATION_DOMAIN');
  expect(() => loadInitialSchema('executor', 'clearinghouse')).toThrow('INVALID_STORAGE_ROLE');
  expect(() => loadInitialSchema('effects', 'control')).toThrow('INVALID_STORAGE_ROLE');
  expect(() => loadInitialSchema('clearinghouse')).toThrow('INVALID_STORAGE_ROLE');
});

it('requires exactly one nonempty initial schema for the selected domain', () => {
  const root = mkdtempSync(join(tmpdir(), 'detent-migrations-'));
  try {
    const dir = join(root, 'executor/migrations');
    mkdirSync(dir, { recursive: true });
    const load = () => loadInitialSchema('executor', 'control', root);
    expect(load).toThrow('MISSING_INITIAL_SCHEMA');
    const sql = join(dir, '001_init.sql');
    writeFileSync(sql, '-- no statements');
    expect(load).toThrow('INVALID_INITIAL_SCHEMA');
    writeFileSync(sql, "SELECT 'a;b'; SELECT 1;");
    expect(load()).toEqual({ domain: 'executor', role: 'control',
      migrations: [{ id: '001_init', statements: ["SELECT 'a;b'", 'SELECT 1'] }] });
    writeFileSync(join(dir, '003_next.sql'), 'SELECT 3');
    expect(load).toThrow('INVALID_INITIAL_SCHEMA');
    writeFileSync(join(dir, '002_add.sql'), '-- empty');
    expect(load).toThrow('INVALID_INITIAL_SCHEMA');
    writeFileSync(join(dir, '002_add.sql'), 'SELECT 2');
    expect(load().migrations.map(m => m.id)).toEqual(['001_init', '002_add', '003_next']);
    writeFileSync(join(dir, '001_extra.sql'), 'SELECT 2');
    expect(load).toThrow('INVALID_INITIAL_SCHEMA');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
