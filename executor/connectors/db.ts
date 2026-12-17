import { z } from 'zod';
import { redactOutbound } from '../../gitlab/src/redact.ts';
import { digest } from '../seal.ts';
import type { Baseline, Plan } from './target.ts';
import { observation, type Limits } from './types.ts';
import type { Mutation } from './mysql-target.ts';

const key = z.string().regex(/^[\w-]{1,80}$/);
const rows = z.array(z.strictObject({ key, version: z.string().min(1).max(128), value: z.string().max(2048) })).max(100);
export const rowSet = z.strictObject({ keys: z.array(key).min(1).max(100), values: z.array(z.string().max(256)).nonempty() });
const registeredSet = rowSet.extend({ kind: z.literal('db').optional() });

export function dbPlan(policy: z.infer<typeof rowSet>, input: unknown, live: Baseline): Plan {
  const records = rows.parse(live.state);
  const patch = z.record(key, z.enum(policy.values)).parse(input);
  const keys = Object.keys(patch).sort();
  if (!keys.length || new Set(records.map(r => r.key)).size !== records.length) throw Error('INVALID_ROWS');
  const payload = keys.map(k => {
    const row = records.find(r => r.key === k);
    if (!row || !policy.keys.includes(k) || row.value === patch[k]) throw Error('INVALID_ROW');
    return { key: k, version: row.version, before: digest(row), value: patch[k] };
  });
  return { payload, units: keys.length, impact: '最多修改 ' + keys.length + ' 行，只改锁定的主键，逐行核对版本和原值。' };
}

export function rowSnapshot(source: string, state: unknown, keys: string[], limits: Limits) {
  const data = [];
  const allowed = rows.parse(state).filter(r => keys.includes(r.key));
  let size = 2;
  for (const row of allowed) {
    const clean = { key: row.key, value: redactOutbound(row.value), version: redactOutbound(row.version) };
    if ((size += Buffer.byteLength(JSON.stringify(clean)) + 1) > limits.maxBytes || data.length >= limits.maxRows) break;
    data.push(clean);
  }
  return observation('db', source, 'ok', '登记行集的只读快照', { data, truncated: allowed.length > data.length });
}

// A registered projection with primary key id, numeric version and a bounded value column.
export function registeredRows(table: string, policy: z.infer<typeof registeredSet>, stop: string): Mutation {
  if (!/^[\w]+$/.test(table)) throw Error('BAD_TABLE');
  const { keys } = registeredSet.parse(policy);
  return {
    async snapshot(tx, lock) {
      const state = rows.parse(await tx.query('SELECT id AS `key`, CAST(version AS CHAR) AS version, value FROM `' +
        table + '` WHERE id IN (' + keys.map(() => '?').join(',') + ') ORDER BY id' + (lock ? ' FOR UPDATE' : ''), keys));
      return { contract: 'detent-cas-v1', version: digest(state), state, stopVerified: true, stop };
    },
    async apply(tx, request) {
      const patches = request.payload as { key: string; version: string; value: string }[];
      for (const row of patches) {
        const result = await tx.execute('UPDATE `' + table +
          '` SET value=?, version=version+1 WHERE id=? AND version=?', [row.value, row.key, row.version]);
        if (result.affectedRows !== 1) throw Error('CAS_FAILED');
      }
      return patches.length;
    },
  };
}
