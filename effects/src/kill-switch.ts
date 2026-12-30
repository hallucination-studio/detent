import { randomUUID } from 'node:crypto';
import { decodeUtf8, encodeUtf8, encodeUuid, isDuplicateKey, MAX_TEXT_ID_BYTES, safeNumber,
  type MysqlClient } from '../../storage/src/index.js';

const actions = ['throttle_rate', 'pause_consumer', 'disable_non_critical_feature',
  'block_new_writes', 'degrade_readonly'] as const;
export const SHRINK_ACTIONS = actions;
export type ShrinkAction = typeof actions[number];

export interface KillSwitchOptions {
  ownsClient?: boolean;
}

const MAX_TRIGGER_ATTEMPTS = 128;

// The target reads these holds as part of its own write guard. No delivery API can clear a hold.
// Every write uses SELECT and INSERT only; UPDATE and DELETE are never required on protections.
export class ShrinkOnlyKillSwitch {
  readonly #client: MysqlClient;
  readonly #allowed: Record<string, readonly ShrinkAction[]>;
  readonly #ownsClient: boolean;

  constructor(client: MysqlClient, allowed: Record<string, readonly ShrinkAction[]>, options: KillSwitchOptions = {}) {
    this.#client = client;
    this.#allowed = structuredClone(allowed);
    this.#ownsClient = options.ownsClient === true;
  }

  async close(): Promise<void> {
    if (this.#ownsClient) await this.#client.close();
  }

  async protectionEpoch(resourceScope: string | readonly string[]): Promise<number> {
    const scopes = typeof resourceScope === 'string' ? [resourceScope] : resourceScope;
    if (!scopes.length) throw Error('MISSING_SCOPE');
    const values = scopes.map(scope => encodeUtf8(scope, MAX_TEXT_ID_BYTES));
    const [row] = await this.#client.query<{ n: unknown }>(
      'SELECT COALESCE(MAX(protection_epoch), 0) AS n FROM protections WHERE resource_scope IN (' +
      values.map(() => '?').join(',') + ')', values);
    return safeNumber(row.n);
  }

  async protections(resourceScope: string): Promise<{ action: ShrinkAction; protectionEpoch: number }[]> {
    const scope = encodeUtf8(resourceScope, MAX_TEXT_ID_BYTES);
    const rows = await this.#client.query<{ action: unknown; protection_epoch: unknown }>(
      'SELECT action, protection_epoch FROM protections WHERE resource_scope = ? ORDER BY protection_epoch ASC', [scope]);
    return rows.map(row => ({
      action: decodeUtf8(row.action) as ShrinkAction,
      protectionEpoch: safeNumber(row.protection_epoch),
    }));
  }

  async #findByRequestId(requestBytes: Buffer, resourceScope: string, action: ShrinkAction) {
    const rows = await this.#client.query<{ resource_scope: unknown; protection_epoch: unknown; action: unknown }>(
      'SELECT resource_scope, protection_epoch, action FROM protections WHERE request_id = ?', [requestBytes]);
    if (!rows.length) return undefined;
    const row = rows[0];
    if (decodeUtf8(row.resource_scope) !== resourceScope || decodeUtf8(row.action) !== action)
      throw Error('PROTECTION_REQUEST_CONFLICT');
    return { resourceScope, action, protectionEpoch: safeNumber(row.protection_epoch) };
  }

  async trigger(resourceScope: string, action: ShrinkAction, requestId: string = randomUUID()) {
    if (!actions.includes(action) || !Object.hasOwn(this.#allowed, resourceScope) ||
        !this.#allowed[resourceScope].includes(action)) throw Error('SHRINK_ONLY_VIOLATION');
    const scope = encodeUtf8(resourceScope, MAX_TEXT_ID_BYTES);
    const requestBytes = encodeUuid(requestId);
    for (let attempt = 0; attempt < MAX_TRIGGER_ATTEMPTS; attempt++) {
      const existing = await this.#findByRequestId(requestBytes, resourceScope, action);
      if (existing) return existing;
      const next = (await this.protectionEpoch(resourceScope)) + 1;
      try {
        await this.#client.execute(
          'INSERT INTO protections (resource_scope, protection_epoch, action, request_id) VALUES (?, CAST(? AS UNSIGNED), ?, ?)',
          [scope, String(next), action, requestBytes]);
        return { resourceScope, action, protectionEpoch: next };
      } catch (error) {
        if (isDuplicateKey(error)) continue;
        throw error;
      }
    }
    throw Error('PROTECTION_CONTENTION');
  }

  async assertNotHeld(resourceScope: string | readonly string[], expectedEpoch?: number): Promise<number> {
    const epoch = await this.protectionEpoch(resourceScope);
    if (expectedEpoch !== undefined && epoch !== expectedEpoch) throw Error('STALE_PROTECTION_EPOCH');
    if (epoch !== 0) throw Error('PROTECTION_HELD');
    return epoch;
  }
}
