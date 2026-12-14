import { z } from 'zod';

const pin = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().min(1);
export const infraRules = z.strictObject({
  planSha256: pin, resources: z.array(id).nonempty(), maxCostDeltaPercent: z.number().nonnegative(),
  allowDestroy: z.boolean().default(false), allowIamExpansion: z.boolean().default(false),
});
export const infraPayload = z.strictObject({
  planSha256: pin, costDeltaPercent: z.number(),
  resources: z.array(z.strictObject({
    id, action: z.enum(['create', 'update', 'destroy', 'replace', 'iam_grant', 'role_binding',
      'create_identity', 'expand_privilege', 'expose_network', 'register_runner', 'register_trust']),
  })).nonempty(),
});

export function validateInfraApply(input: z.infer<typeof infraPayload>, policy: z.input<typeof infraRules>) {
  const p = infraPayload.parse(input);
  const r = infraRules.parse(policy);
  const ids = new Set(p.resources.map(resource => resource.id));
  if (p.planSha256 !== r.planSha256 || ids.size !== p.resources.length ||
      ids.size !== r.resources.length || !p.resources.every(resource => r.resources.includes(resource.id))) throw Error('PLAN_MISMATCH');
  if (p.costDeltaPercent > r.maxCostDeltaPercent) throw Error('COST_LIMIT');
  for (const { action } of p.resources) {
    if (['destroy', 'replace'].includes(action) && !r.allowDestroy) throw Error('DESTROY_DENIED');
    if (['iam_grant', 'role_binding', 'create_identity', 'expand_privilege'].includes(action) && !r.allowIamExpansion)
      throw Error('IAM_DENIED');
  }
}
