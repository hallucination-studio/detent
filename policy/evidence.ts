import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { securityTier } from '../constitution/verify-sop-dag.js';
import { canonicalJson, digest, releaseRequest, sha } from './release.js';

const id = z.int().positive();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const promotionReceiptPayloadSchema = z.strictObject({
  version: z.literal(1),
  source_project_id: id,
  service: releaseRequest.shape.service,
  target_env: releaseRequest.shape.target_env,
  tier: securityTier,
  git_sha: sha,
  artifact_digest: digest,
  build_job_id: id,
  ci_project_id: id,
  pipeline_id: id,
  job_id: id,
  manifest_sha256: hash,
  outcome: z.enum(['SUCCEEDED', 'ROLLED_BACK', 'FAILED']),
  verified_at: z.iso.datetime({ offset: true }),
  expires_at: z.iso.datetime({ offset: true }),
});
const promotionReceiptSchema = promotionReceiptPayloadSchema.extend({ signature: hash });
type Payload = z.infer<typeof promotionReceiptPayloadSchema>;
export type PromotionReceipt = z.infer<typeof promotionReceiptSchema>;

export function signPromotionReceipt(input: Payload, key: string): PromotionReceipt {
  const payload = promotionReceiptPayloadSchema.parse(input);
  const signature = createHmac('sha256', key).update(canonicalJson(payload)).digest('hex');
  return { ...payload, signature };
}

export function verifyPromotionReceipt(
  raw: unknown,
  expected: {
    sourceProjectId: number;
    service: string;
    targetEnv: string;
    tier: Payload['tier'];
    gitSha: string;
    artifactDigest: string;
    ciProjectId: number;
    jobId: number;
  },
  options: { key?: string; now?: Date } = {},
): PromotionReceipt {
  const receipt = promotionReceiptSchema.parse(raw);
  const { signature, ...payload } = receipt;
  if (payload.outcome !== 'SUCCEEDED') throw Error('receipt_not_succeeded');
  if (
    payload.source_project_id !== expected.sourceProjectId ||
    payload.service !== expected.service ||
    payload.target_env !== expected.targetEnv ||
    payload.tier !== expected.tier ||
    payload.git_sha !== expected.gitSha ||
    payload.artifact_digest !== expected.artifactDigest ||
    payload.ci_project_id !== expected.ciProjectId ||
    payload.job_id !== expected.jobId
  ) throw Error('receipt_mismatch');
  const now = (options.now ?? new Date()).getTime();
  if (!(Date.parse(payload.verified_at) <= now && now < Date.parse(payload.expires_at)))
    throw Error('receipt_expired');
  if (options.key !== undefined) {
    const signed = signPromotionReceipt(payload, options.key);
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(signed.signature)))
      throw Error('receipt_signature_mismatch');
  }
  return receipt;
}
