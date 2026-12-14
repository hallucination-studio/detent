import { z } from 'zod';
import { encodeUtf8, isRetryableLockError, MAX_TEXT_ID_BYTES, safeNumber, type MysqlClient } from '../../../storage/src/index.js';
import { digest, fingerprints } from './fingerprints.js';
import { type EffectBatch, type EffectEnvelope,
  type EffectExecutionAdapter, type ExecutionContext, type LiveReference } from './types.js';

const host = z.string().regex(/^[a-z0-9.-]+$/);
const method = z.enum(['POST', 'PUT', 'PATCH', 'DELETE']);
const path = z.string().regex(/^\/[a-zA-Z0-9_/-]+$/);
const schemaId = z.string().min(1);
const route = { host, method, path, schemaId };
export const externalRules = z.strictObject({
  routes: z.array(z.strictObject({ ...route,
    fields: z.record(z.string().min(1), z.enum(['string', 'number', 'boolean'])),
  })).nonempty(),
  maxTotalInvocations: z.int().positive(),
});
export const externalPayload = z.strictObject({
  ...route, body: z.record(z.string().min(1), z.union([z.string(), z.number(), z.boolean()])),
});

export function validateExternalInvoke(input: z.infer<typeof externalPayload>, policy: z.infer<typeof externalRules>) {
  const p = externalPayload.parse(input);
  const r = externalRules.parse(policy);
  const allowed = r.routes.some(rule => rule.host === p.host && rule.method === p.method &&
    rule.path === p.path && rule.schemaId === p.schemaId &&
    Object.keys(rule.fields).length === Object.keys(p.body).length &&
    Object.entries(rule.fields).every(([k, type]) => Object.hasOwn(p.body, k) && typeof p.body[k] === type));
  if (!allowed) throw Error('EGRESS_DENIED');
}

export interface EgressProxyOptions {
  ownsClient?: boolean;
}

// The target owns this separate quota database. Lost responses still spend an invocation.
export class EgressCapabilityProxy implements EffectExecutionAdapter {
  readonly #client: MysqlClient;
  readonly #ownsClient: boolean;
  readonly #approved = new Map<string, string>();
  readonly #scope: string;
  readonly #scopeBytes: Buffer;
  readonly #rules: z.infer<typeof externalRules>;
  readonly #targets: string;

  constructor(client: MysqlClient, rules: z.infer<typeof externalRules>, batch: EffectBatch,
    authorizedTargetsDigest: string, private readonly target: EffectExecutionAdapter,
    options: EgressProxyOptions = {}) {
    const frozen = structuredClone(batch);
    this.#client = client;
    this.#ownsClient = options.ownsClient === true;
    this.#scope = frozen.resourceScope;
    this.#scopeBytes = encodeUtf8(frozen.resourceScope, MAX_TEXT_ID_BYTES);
    this.#rules = externalRules.parse(rules);
    this.#targets = fingerprints(frozen).authorizedTargetsDigest;
    if (authorizedTargetsDigest !== this.#targets) throw Error('TARGET_SET_MISMATCH');
    for (const item of frozen.items) {
      if (item.family !== 'external.invoke') continue;
      validateExternalInvoke(item.payload, this.#rules);
      if (this.#approved.has(item.effectId)) throw Error('DUPLICATE_EFFECT');
      this.#approved.set(item.effectId, digest(item));
    }
  }

  async close(): Promise<void> {
    if (this.#ownsClient) await this.#client.close();
  }

  assertBound(scope: string, rules: z.infer<typeof externalRules>, targetsDigest: string) {
    if (this.#scope !== scope || this.#targets !== targetsDigest || digest(this.#rules) !== digest(rules))
      throw Error('EGRESS_POLICY_MISMATCH');
  }

  covers(ref: LiveReference) {
    return ref.resourceScope === this.#scope && this.#approved.get(ref.effectId) === ref.targetDigest;
  }

  queryLiveReality(ref: LiveReference) {
    if (ref.resourceScope !== this.#scope) throw Error('SCOPE_MISMATCH');
    return this.target.queryLiveReality(ref);
  }

  async invoke(item: EffectEnvelope, context: ExecutionContext) {
    const { resourceScope, targetDigest, effectId, fencingEpoch, idempotencyKey } = context;
    if (item.family !== 'external.invoke' || resourceScope !== this.#scope ||
        this.#targets !== context.authorizedTargetsDigest || this.#approved.get(item.effectId) !== digest(item) ||
        this.#approved.get(item.effectId) !== targetDigest) throw Error('TARGET_SET_MISMATCH');
    if (idempotencyKey !== item.effectId || effectId !== item.effectId) throw Error('IDEMPOTENCY_KEY_MISMATCH');
    validateExternalInvoke(item.payload, this.#rules);
    if (!Number.isSafeInteger(fencingEpoch) || fencingEpoch < 1) throw Error('STALE_FENCING_EPOCH');

    const debitSql = 'UPDATE egress_usage SET spent = spent + 1, fencing_epoch = CAST(? AS UNSIGNED) ' +
      'WHERE resource_scope = ? AND spent < CAST(? AS UNSIGNED) AND fencing_epoch <= CAST(? AS UNSIGNED)';
    const debitParams = [String(fencingEpoch), this.#scopeBytes, String(this.#rules.maxTotalInvocations), String(fencingEpoch)];
    // Fast path: 1-RTT atomic autocommit row-locked UPDATE when the scope row already exists.
    let debited = false;
    try {
      debited = (await this.#client.execute(debitSql, debitParams)).affectedRows === 1;
    } catch (error) {
      if (!isRetryableLockError(error)) throw error;
    }
    if (!debited) {
      await this.#client.transaction(async tx => {
        await tx.execute(
          'INSERT INTO egress_usage (resource_scope, spent, fencing_epoch) VALUES (?, 0, 0) ON DUPLICATE KEY UPDATE resource_scope = resource_scope',
          [this.#scopeBytes]);
        const updated = await tx.execute(debitSql, debitParams);
        if (updated.affectedRows !== 1) {
          const [row] = await tx.query<{ fencing_epoch: unknown }>(
            'SELECT fencing_epoch FROM egress_usage WHERE resource_scope = ?', [this.#scopeBytes]);
          throw Error(row && safeNumber(row.fencing_epoch) > fencingEpoch ? 'STALE_FENCING_EPOCH' : 'TARGET_QUOTA_EXCEEDED');
        }
      }, { retries: 5 });
    }

    // Only transmit after the quota debit transaction is durably committed.
    return await this.target.invoke(item, context);
  }
}
