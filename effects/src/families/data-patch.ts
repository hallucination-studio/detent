import { z } from 'zod';
import { digest } from './fingerprints.js';

const pin = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().min(1);
const values = z.record(id, z.union([z.string(), z.number(), z.boolean(), z.null()]));
export const dataRules = z.strictObject({
  targetSetDigest: pin, allowedColumns: z.array(id).nonempty(), expectedVersions: z.record(id, id),
  beforeImageRequired: z.boolean(), maxRows: z.int().positive(), txTimeoutMs: z.int().positive(),
});
export const dataPayload = z.strictObject({
  targetSetDigest: pin, txTimeoutMs: z.int().positive(),
  rows: z.array(z.strictObject({ id, expectedVersion: id, changes: values, beforeImage: values.optional() })).nonempty(),
});

export function validateDataPatch(input: z.infer<typeof dataPayload>, policy: z.infer<typeof dataRules>) {
  const p = dataPayload.parse(input);
  const r = dataRules.parse(policy);
  const ids = p.rows.map(row => row.id);
  if (new Set(ids).size !== ids.length || p.targetSetDigest !== r.targetSetDigest ||
      digest(ids.sort()) !== r.targetSetDigest) throw Error('TARGET_SET_MISMATCH');
  if (ids.length > r.maxRows || p.txTimeoutMs > r.txTimeoutMs) throw Error('PATCH_BOUNDS');
  for (const row of p.rows) {
    if (row.expectedVersion !== r.expectedVersions[row.id]) throw Error('ROW_CAS_REJECTED');
    const columns = Object.keys(row.changes);
    if (!columns.length || !columns.every(key => r.allowedColumns.includes(key))) throw Error('COLUMN_DENIED');
    if (r.beforeImageRequired && !columns.every(key => row.beforeImage && Object.hasOwn(row.beforeImage, key)))
      throw Error('BEFORE_IMAGE_REQUIRED');
  }
}
