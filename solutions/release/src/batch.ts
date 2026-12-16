import { z } from 'zod';
import { batchSchema, digest, type EffectBatch } from '../../../effects/src/index.js';
import { gitSha, ReleaseArtifactAttestation, ReleaseTargetGraph } from './provenance.js';
import type { SqlDiffFile } from './ddl-scanner.js';

export interface ReleasePlan {
  issueRef: string;
  resourceScope: string;
  attestation: ReleaseArtifactAttestation;
  targets: ReleaseTargetGraph;
  targetEnv: string;
  currentSha: string;
  currentStepPercent?: number;
  rollbackSha?: string;
  stepPercent: number;
  ttlSeconds: number;
  sqlDiff: SqlDiffFile[];
}

export function buildContainerReleaseBatch(plan: ReleasePlan): EffectBatch {
  const { issueRef, resourceScope, targetEnv, stepPercent, ttlSeconds } = plan;
  const artifact = ReleaseArtifactAttestation.parse(plan.attestation);
  const { service, imageDigest, gitSha: targetVersion } = artifact;
  const graph = ReleaseTargetGraph.parse(plan.targets);
  if (!graph.some(t => t.service === service && t.env === targetEnv)) throw Error('UNKNOWN_TARGET');
  if (targetEnv === 'prod' && !artifact.preProdReceiptDigest) throw Error('PRE_PROD_RECEIPT_REQUIRED');
  const baseline = gitSha.parse(plan.currentSha);
  const current = z.int().min(0).max(100).optional().parse(plan.currentStepPercent);
  const recoveryAnchor = gitSha.optional().parse(plan.rollbackSha) ?? baseline;
  if (baseline === targetVersion && (current === undefined || stepPercent <= current)) throw Error('UNCHANGED_VERSION');
  const key = service + '/' + targetEnv;
  // Bind the evidence to the frozen change, while keeping retries on the same external keys.
  const groupId = digest({ artifact, graph, sqlDiff: plan.sqlDiff });
  const identity = [resourceScope, key, targetVersion, imageDigest];
  return batchSchema.parse({ issueRef, resourceScope, items: [
    { family: 'artifact.publish', targetId: 'artifact/' + key, recipientId: service, groupId,
      effectId: digest(['artifact.publish', ...identity]),
      payload: { namespace: service, visibility: 'private', sha256: imageDigest.slice(7),
        overwrite: false, autoConsumed: false } },
    { family: 'pointer.switch', targetId: 'pointer/' + key, recipientId: key, groupId,
      effectId: digest(['pointer.switch', ...identity, baseline, ...(current === undefined ? [] : [current]), stepPercent]),
      payload: { key, expectedCurrentVersion: baseline, targetVersion, ttlSeconds, stepPercent,
        ...(current === undefined ? {} : { currentStepPercent: current }), recoveryAnchor } },
  ] });
}
