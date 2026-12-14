import { z } from 'zod';

const visibility = z.enum(['private', 'public']);
export const artifactRules = z.strictObject({
  namespaces: z.array(z.string().min(1)), visibility: z.array(visibility),
  allowAutoConsumption: z.boolean().default(false),
});
export const artifactPayload = z.strictObject({
  namespace: z.string().min(1), visibility, sha256: z.string().regex(/^[a-f0-9]{64}$/),
  overwrite: z.literal(false), autoConsumed: z.boolean(),
});

export function validateArtifactPublish(input: z.infer<typeof artifactPayload>, policy: z.input<typeof artifactRules>) {
  const p = artifactPayload.parse(input);
  const r = artifactRules.parse(policy);
  if (!r.namespaces.includes(p.namespace) || !r.visibility.includes(p.visibility) ||
      (p.autoConsumed && !r.allowAutoConsumption)) throw Error('ARTIFACT_DENIED');
}
