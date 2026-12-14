import { DatabaseSync } from 'node:sqlite';

const actions = ['throttle_rate', 'pause_consumer', 'disable_non_critical_feature',
  'block_new_writes', 'degrade_readonly'] as const;
export type ShrinkAction = typeof actions[number];

// The target reads these holds as part of its own write guard. No delivery API can clear a hold.
export class ShrinkOnlyKillSwitch {
  readonly #db: DatabaseSync;
  readonly #allowed: Record<string, readonly ShrinkAction[]>;

  constructor(file: string, allowed: Record<string, readonly ShrinkAction[]>) {
    this.#allowed = structuredClone(allowed);
    this.#db = new DatabaseSync(file);
    this.#db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS protections (
        scope TEXT NOT NULL, protectionEpoch INTEGER NOT NULL, action TEXT NOT NULL,
        PRIMARY KEY(scope,protectionEpoch)
      ) STRICT;`);
  }

  close() { this.#db.close(); }

  protectionEpoch(resourceScope: string) {
    const row = this.#db.prepare('SELECT IFNULL(MAX(protectionEpoch),0) AS n FROM protections WHERE scope=?')
      .get(resourceScope)!;
    return Number(row.n);
  }

  protections(resourceScope: string) {
    return this.#db.prepare('SELECT action, protectionEpoch FROM protections WHERE scope=? ORDER BY protectionEpoch')
      .all(resourceScope).map(row => ({ action: row.action as ShrinkAction, protectionEpoch: Number(row.protectionEpoch) }));
  }

  trigger(resourceScope: string, action: ShrinkAction) {
    if (!actions.includes(action) || !Object.hasOwn(this.#allowed, resourceScope) ||
        !this.#allowed[resourceScope].includes(action)) throw Error('SHRINK_ONLY_VIOLATION');
    const row = this.#db.prepare(`INSERT INTO protections
      SELECT ?,IFNULL(MAX(protectionEpoch),0)+1,? FROM protections WHERE scope=?
      RETURNING protectionEpoch`).get(resourceScope, action, resourceScope)!;
    return { resourceScope, action, protectionEpoch: Number(row.protectionEpoch) };
  }

  assertNotHeld(resourceScope: string, expectedEpoch?: number) {
    const epoch = this.protectionEpoch(resourceScope);
    if (expectedEpoch !== undefined && epoch !== expectedEpoch) throw Error('STALE_PROTECTION_EPOCH');
    if (epoch !== 0) throw Error('PROTECTION_HELD');
    return epoch;
  }
}
