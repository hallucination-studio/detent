import { z } from 'zod';
import { artifactPayload } from './artifact-publish.js';
import { dataPayload } from './data-patch.js';
import { externalPayload } from './external-invoke.js';
import { gitPayload } from './git-propose.js';
import { infraPayload } from './infra-apply.js';
import { jobPayload } from './job-run-bounded.js';
import { pointerPayload } from './pointer-switch.js';

export type FailureDisposition = 'stop' | 'undo' | 'compensate' | 'recover' | 'accept_residual';
const id = z.string().min(1).max(256);
function envelope<const F extends string, P extends z.ZodType>(family: F, payload: P) {
  return z.strictObject({
    family: z.literal(family), targetId: id, recipientId: id, groupId: id, effectId: id, payload,
    authorityChanges: z.array(z.enum(['create_identity', 'iam_grant', 'role_binding', 'expose_network',
      'register_runner', 'register_trust', 'expand_privilege'])).optional(),
  });
}
export const envelopeSchema = z.discriminatedUnion('family', [
  envelope('git.propose', gitPayload), envelope('artifact.publish', artifactPayload),
  envelope('pointer.switch', pointerPayload), envelope('data.patch', dataPayload),
  envelope('infra.apply', infraPayload), envelope('job.run_bounded', jobPayload),
  envelope('external.invoke', externalPayload),
]);
export type EffectEnvelope = z.infer<typeof envelopeSchema>;
export type EffectFamily = EffectEnvelope['family'];
export const batchSchema = z.strictObject({
  issueRef: id, resourceScope: id, items: z.array(envelopeSchema).min(1).max(5000),
  selfReportedTestsPassed: z.boolean().optional().describe('Optional batch metadata only. Ignored as verification evidence. Omit.'),
});
export type EffectBatch = z.infer<typeof batchSchema>;

export interface LiveReference {
  resourceScope: string;
  effectId: string;
  targetDigest: string;
}
export type LiveRealityCheck =
  | { status: 'ABSENT' | 'PREFERENCE_CHANGED' | 'UNKNOWN' }
  | { status: 'APPLIED' | 'PROVEN_NO_EFFECT'; targetDigest: string; evidenceDigest: string };

export interface ExecutionContext extends LiveReference {
  fencingEpoch: number;
  protectionEpoch: number;
  authorizedTargetsDigest: string;
  idempotencyKey: string;
}

export interface EffectExecutionAdapter {
  queryLiveReality(ref: LiveReference): LiveRealityCheck | Promise<LiveRealityCheck>;
  invoke(item: EffectEnvelope, context: ExecutionContext): void | Promise<void>;
}
