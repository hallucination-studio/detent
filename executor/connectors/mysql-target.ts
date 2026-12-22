import { decodeUtf8, safeNumber, type MysqlClient, type MysqlExecutor } from '../../storage/src/index.ts';
import { digest } from '../seal.ts';
import { plan, type Policy } from './registry.ts';
import { evidence, permits, type Baseline, type Dispatch, type Evidence, type Target } from './target.ts';
import { ancestorScopes } from './types.ts';

export const targetMigration = { id: '001_target', statements: [
  'CREATE TABLE target_fences (scope VARBINARY(1024) PRIMARY KEY, epoch BIGINT UNSIGNED NOT NULL, spent BIGINT UNSIGNED NOT NULL) ENGINE=InnoDB',
  'CREATE TABLE target_audit (effect BINARY(64) PRIMARY KEY, proof VARBINARY(2048) NOT NULL) ENGINE=InnoDB',
] };

// BINARY(64) stores the 64 ASCII hex digits of the effect ID.
const effectKey = (id: string) => Buffer.from(evidence.shape.effectId.parse(id), 'ascii');

export interface Mutation {
  snapshot(tx: MysqlExecutor, lock: boolean): Promise<Baseline>;
  // Only transactional changes on tx. No external calls or deferred dispatch.
  apply(tx: MysqlExecutor, request: Dispatch): Promise<number>;
}

function matches(p: Policy, r: Dispatch, live: Baseline) {
  if (p.resourceScope !== r.resourceScope || p.target !== r.target || p.operation !== r.operation) return false;
  if (p.action.kind === 'adapter') return false;
  const data = r.payload as Record<string, unknown>;
  const input = {
    git: () => ({ base: data.base, files: data.files }),
    db: () => Object.fromEntries((r.payload as { key: string; value: string }[]).map(v => [v.key, v.value])),
    http: () => data.body,
    deploy: () => r.condition ? {} : data.next,
  }[p.action.kind]();
  const expected = plan(p, input, live);
  return digest([expected.payload, expected.units, expected.condition]) === digest([r.payload, r.units, r.condition]) &&
    r.effectId === digest([p.resourceScope, p.target, p.operation, live.version, digest(expected.payload)]);
}

// The protections schema can have a different owner. Its indexed empty range must be locked too.
export function mysqlTarget(reader: MysqlClient, writer: MysqlClient, protectionDatabase: string, p: Policy,
  mutation: Mutation, healthy: Target['healthy']): Target {
  if (reader === writer || !/^[\w-]{1,64}$/.test(protectionDatabase)) throw Error('INVALID_TARGET');
  const scope = Buffer.from(p.resourceScope);
  const scopes = [...ancestorScopes(p.resourceScope).map(parent => Buffer.from(parent)), scope];
  const protections = 'SELECT protection_epoch FROM `' + protectionDatabase + '`.protections WHERE resource_scope IN (' +
    scopes.map(() => '?').join(',') + ')';
  return {
    read: () => reader.transaction(async tx => {
      if ((await tx.query(protections, scopes)).length) throw Error('PROTECTION_HELD');
      return mutation.snapshot(tx, false);
    }, { readOnly: true }),
    healthy,
    async lookup(effectId) {
      const [row] = await reader.query('SELECT proof FROM target_audit WHERE effect=?', [effectKey(effectId)]);
      return row && evidence.parse(JSON.parse(decodeUtf8(row.proof)));
    },
    async send(request) {
      const r = structuredClone(request);
      const effect = effectKey(r.effectId);
      await writer.transaction(async tx => {
        await tx.execute('INSERT INTO target_fences VALUES (?,0,0) ON DUPLICATE KEY UPDATE epoch=epoch', [scope]);
        const [head] = await tx.query('SELECT epoch,spent FROM target_fences WHERE scope=? FOR UPDATE', [scope]);
        if ((await tx.query('SELECT effect FROM target_audit WHERE effect=? FOR UPDATE', [effect])).length) return;
        const holds = await tx.query(protections + ' FOR SHARE', scopes);
        const live = await mutation.snapshot(tx, true);
        const proof: Evidence = { effectId: r.effectId, requestDigest: digest(r), applied: 0, result: 'stale' };
        if (permits(r, live, safeNumber(head.epoch), holds.length) && matches(p, r, live)) {
          const exhausted = p.action.kind === 'http' && safeNumber(head.spent) >= p.action.quota;
          proof.applied = exhausted ? 0 : await mutation.apply(tx, r);
          if (!Number.isSafeInteger(proof.applied) || proof.applied < 0 || proof.applied > r.units) throw Error('INVALID_COUNT');
          proof.result = proof.applied ? 'applied' : 'rejected';
          await tx.execute('UPDATE target_fences SET epoch=?,spent=spent+? WHERE scope=?', [r.fencingEpoch, proof.applied, scope]);
        }
        await tx.execute('INSERT INTO target_audit VALUES (?,?)', [effect, Buffer.from(JSON.stringify(proof))]);
      }, { serializable: true, retries: 2 });
    },
  };
}
