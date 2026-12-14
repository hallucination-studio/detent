import { z } from 'zod';

const limits = {
  maxCpuCores: z.number().positive(), maxMemoryMb: z.int().positive(),
  maxDurationSeconds: z.int().positive(), ioScope: z.array(z.string().min(1)),
};
export const jobRules = z.strictObject(limits);
export const jobPayload = z.strictObject({
  ...limits, dbWrite: z.boolean(), networkEgress: z.boolean(), executableSha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export function validateBoundedJob(input: z.infer<typeof jobPayload>, policy: z.infer<typeof jobRules>,
  hasSeparateGrant: (family: 'data.patch' | 'external.invoke') => boolean = () => false) {
  const p = jobPayload.parse(input);
  const r = jobRules.parse(policy);
  if (p.maxCpuCores > r.maxCpuCores || p.maxMemoryMb > r.maxMemoryMb ||
      p.maxDurationSeconds > r.maxDurationSeconds || !p.ioScope.every(scope => r.ioScope.includes(scope)))
    throw Error('JOB_BOUNDS');
  if ((p.dbWrite && hasSeparateGrant('data.patch') !== true) ||
      (p.networkEgress && hasSeparateGrant('external.invoke') !== true)) throw Error('SEPARATE_GRANT_REQUIRED');
}
