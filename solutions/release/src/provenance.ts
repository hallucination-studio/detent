import { z } from 'zod';

const name = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
export const gitSha = z.string().regex(/^[a-f0-9]{40}$/);
export const ReleaseArtifactAttestation = z.strictObject({
  service: name, gitSha, imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  protectedDefaultBranch: z.literal(true), buildUrl: z.httpUrl(),
  preProdReceiptDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type ReleaseArtifactAttestation = z.infer<typeof ReleaseArtifactAttestation>;

const reference = z.strictObject({ service: name, env: name });
const target = reference.extend({
  requires: z.array(name).max(8).default([]),
  dependencies: z.array(reference).max(8).default([]),
});
const key = (ref: z.infer<typeof reference>) => ref.service + '/' + ref.env;

export const ReleaseTargetGraph = z.array(target).nonempty().superRefine((targets, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  const nodes = new Map(targets.map(t => [key(t), t]));
  if (nodes.size !== targets.length) return fail('DUPLICATE_TARGET');
  const pending = new Map<string, number>();
  const dependants = new Map<string, string[]>();
  const ready: string[] = [];
  for (const t of targets) {
    const id = key(t);
    const edges = [...t.requires.map(env => key({ service: t.service, env })), ...t.dependencies.map(key)];
    if (t.dependencies.some(d => d.service === t.service) || new Set(edges).size !== edges.length)
      return fail('INVALID_DEPENDENCY');
    for (const edge of edges) {
      if (!nodes.has(edge)) return fail('MISSING_TARGET');
      const list = dependants.get(edge) ?? [];
      list.push(id);
      dependants.set(edge, list);
    }
    pending.set(id, edges.length);
    if (!edges.length) ready.push(id);
  }

  // Cross-service edges participate in the sort but never supply pre-production evidence.
  const reachesPreProd = new Set<string>();
  for (const id of ready) {
    const t = nodes.get(id)!;
    if (t.env === 'pre_prod' || t.requires.some(env => reachesPreProd.has(key({ service: t.service, env }))))
      reachesPreProd.add(id);
    for (const next of dependants.get(id) ?? []) {
      const left = pending.get(next)! - 1;
      pending.set(next, left);
      if (!left) ready.push(next);
    }
  }
  if (ready.length !== nodes.size) return fail('TARGET_CYCLE');
  if (targets.some(t => t.env === 'prod' && !reachesPreProd.has(key(t)))) fail('PRE_PROD_UNREACHABLE');
});
export type ReleaseTargetGraph = z.input<typeof ReleaseTargetGraph>;
