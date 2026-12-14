import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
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

// The target owns this separate quota database. Lost responses still spend an invocation.
export class EgressCapabilityProxy implements EffectExecutionAdapter {
  readonly #db: DatabaseSync;
  readonly #approved = new Map<string, string>();
  readonly #scope: string;
  readonly #rules: z.infer<typeof externalRules>;
  readonly #targets: string;

  constructor(file: string, rules: z.infer<typeof externalRules>, batch: EffectBatch,
    authorizedTargetsDigest: string, private readonly target: EffectExecutionAdapter) {
    const frozen = structuredClone(batch);
    this.#scope = frozen.resourceScope;
    this.#rules = externalRules.parse(rules);
    this.#targets = fingerprints(frozen).authorizedTargetsDigest;
    if (authorizedTargetsDigest !== this.#targets) throw Error('TARGET_SET_MISMATCH');
    for (const item of frozen.items) {
      if (item.family !== 'external.invoke') continue;
      validateExternalInvoke(item.payload, this.#rules);
      if (this.#approved.has(item.effectId)) throw Error('DUPLICATE_EFFECT');
      this.#approved.set(item.effectId, digest(item));
    }
    this.#db = new DatabaseSync(file);
    this.#db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS usage (
        scope TEXT PRIMARY KEY, spent INTEGER NOT NULL, epoch INTEGER NOT NULL
      ) STRICT;`);
  }

  close() { this.#db.close(); }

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

  invoke(item: EffectEnvelope, context: ExecutionContext) {
    const { resourceScope, targetDigest, effectId, fencingEpoch, idempotencyKey } = context;
    if (item.family !== 'external.invoke' || resourceScope !== this.#scope ||
        this.#targets !== context.authorizedTargetsDigest || this.#approved.get(item.effectId) !== digest(item) ||
        this.#approved.get(item.effectId) !== targetDigest) throw Error('TARGET_SET_MISMATCH');
    if (idempotencyKey !== item.effectId || effectId !== item.effectId) throw Error('IDEMPOTENCY_KEY_MISMATCH');
    validateExternalInvoke(item.payload, this.#rules);
    if (!Number.isSafeInteger(fencingEpoch) || fencingEpoch < 1) throw Error('STALE_FENCING_EPOCH');
    const result = this.#db.prepare(`INSERT INTO usage VALUES (?,1,?)
      ON CONFLICT(scope) DO UPDATE SET spent=spent+1,epoch=excluded.epoch
      WHERE spent < ? AND epoch <= excluded.epoch`)
      .run(resourceScope, fencingEpoch, this.#rules.maxTotalInvocations);
    if (!result.changes) {
      const epoch = this.#db.prepare('SELECT epoch FROM usage WHERE scope=?').get(resourceScope)!.epoch;
      throw Error(Number(epoch) > fencingEpoch ? 'STALE_FENCING_EPOCH' : 'TARGET_QUOTA_EXCEEDED');
    }
    return this.target.invoke(item, context);
  }
}
