import { createHmac, timingSafeEqual, verify } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { batchSchema, digest, fingerprints, type EffectBatch, type ProtectedEffectGateway } from '../../effects/src/index.js';
import type { IndependentVerifier } from '../../verification/src/index.js';
import { pipelineInputs, type GitLabClient, type PipelineInputs } from './client.js';

const project = z.union([z.int().positive(), z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.int())]);
export const OidcWorkloadClaims = z.object({
  project_id: project, job_project_id: project.optional(),
  ref: z.string().min(1), ref_type: z.string().optional(),
  ref_protected: z.union([z.boolean(), z.enum(['true', 'false'])]).transform(v => v === true || v === 'true'),
  environment: z.string().optional(), exp: z.int(), nbf: z.int().optional(),
  iss: z.string().optional(), aud: z.union([z.string(), z.array(z.string())]).optional(),
  pipeline_source: z.string().optional(),
});
export type OidcWorkloadClaims = z.infer<typeof OidcWorkloadClaims>;
interface Identity {
  expectedProjectId: number;
  expectedProtectedRef: string;
  expectedEnvironment?: string;
  expectedIssuer?: string;
  expectedAudience?: string;
  nowMs?: number;
}
type OidcOptions = Identity & ({ secret: string | Uint8Array; verifySignature?: never } |
  { secret?: never; verifySignature: (input: string, signature: Buffer, header: { alg: string; kid?: string }) => boolean });

export function verifyOidcWorkloadToken(token: string, options: OidcOptions) {
  const parts = token.length <= 32768 && /^([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(token);
  if (!parts) throw Error('INVALID_OIDC_TOKEN');
  const [, head, payload, mac] = parts;
  const decode = (data: string) => JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  const header = z.object({ alg: z.string(), kid: z.string().optional() }).parse(decode(head));
  const input = head + '.' + payload;
  const signature = Buffer.from(mac, 'base64url');
  if (signature.toString('base64url') !== mac || header.alg === 'none') throw Error('INVALID_OIDC_SIGNATURE');
  if (options.verifySignature) {
    if (options.verifySignature(input, signature, header) !== true) throw Error('INVALID_OIDC_SIGNATURE');
  } else {
    if (!options.secret?.length || header.alg !== 'HS256') throw Error('INVALID_OIDC_SIGNATURE');
    const expected = createHmac('sha256', options.secret).update(input).digest();
    if (expected.length !== signature.length || !timingSafeEqual(signature, expected)) throw Error('INVALID_OIDC_SIGNATURE');
  }
  const claims = OidcWorkloadClaims.parse(decode(payload));
  const now = (options.nowMs ?? Date.now()) / 1000;
  if (!Number.isFinite(now) || claims.exp <= now) throw Error('OIDC_TOKEN_EXPIRED');
  if (claims.nbf !== undefined && claims.nbf > now) throw Error('OIDC_NOT_YET_VALID');
  if (!claims.ref_protected) throw Error('UNPROTECTED_REF_DENIED');
  if (claims.project_id !== options.expectedProjectId ||
      (claims.job_project_id !== undefined && claims.job_project_id !== options.expectedProjectId))
    throw Error('OIDC_PROJECT_MISMATCH');
  if (claims.ref !== options.expectedProtectedRef || (claims.ref_type !== undefined && claims.ref_type !== 'branch'))
    throw Error('OIDC_REF_MISMATCH');
  if (options.expectedEnvironment !== undefined && claims.environment !== options.expectedEnvironment)
    throw Error('OIDC_ENVIRONMENT_MISMATCH');
  if (options.expectedIssuer && claims.iss !== options.expectedIssuer) throw Error('OIDC_ISSUER_MISMATCH');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (options.expectedAudience && !aud.includes(options.expectedAudience)) throw Error('OIDC_AUDIENCE_MISMATCH');
  return claims;
}

interface ChangeJob {
  projectId: number; issueRef: string; unitId: string; resourceScope: string; changeDigest: string;
  service?: string; targetEnv?: string;
}
interface Revision { mrIid: number; headSha: string; track: string }
function revisionDigest({ mrIid, headSha, track }: Revision) {
  z.int().positive().parse(mrIid);
  z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/).parse(headSha);
  z.string().min(1).max(128).parse(track);
  return digest({ mrIid, headSha, track });
}

export class PipelineDispatcher {
  constructor(private readonly gitlab: Pick<GitLabClient, 'triggerProtectedPipeline' | 'protectedDefaultBranch'>) {}
  #send(projectId: number, inputs: PipelineInputs) {
    return this.gitlab.triggerProtectedPipeline({ projectId, ref: this.gitlab.protectedDefaultBranch, inputs });
  }
  #change(job: ChangeJob): Omit<PipelineInputs, 'purpose'> {
    return { issue_ref: job.issueRef, unit_id: job.unitId, resource_scope: job.resourceScope,
      change_digest: job.changeDigest, service: job.service, target_env: job.targetEnv };
  }
  dispatchIndependentVerify(job: ChangeJob) {
    return this.#send(job.projectId, { purpose: 'verify', ...this.#change(job) });
  }
  dispatchProtectedExecute(job: ChangeJob & { grantId: string }) {
    return this.#send(job.projectId, { purpose: 'execute', ...this.#change(job), grant_id: job.grantId });
  }
  dispatchScheduledReconcile(job: { projectId: number; resourceScope?: string }) {
    return this.#send(job.projectId, { purpose: 'reconcile', resource_scope: job.resourceScope });
  }
  dispatchEvolutionGate(job: Revision & { projectId: number }) {
    return this.#send(job.projectId, { purpose: 'evolution_gate', mr_iid: job.mrIid, change_digest: revisionDigest(job) });
  }
}

export async function runScheduledReconciliation(gateways: Map<string, ProtectedEffectGateway>) {
  const receipts = [];
  for (const [scope, gateway] of gateways) receipts.push(await gateway.reconcileScope(scope));
  const checkpoints = receipts.map(({ resourceScope, sequence, checkpointDigest, checkpointSignature }) =>
    ({ resourceScope, sequence, checkpointDigest, checkpointSignature }));
  const exceptions = receipts.flatMap(r => r.exceptions);
  return { receipts, checkpoints, exceptions, pending: receipts.reduce((n, r) => n + r.pending, 0) };
}

type Job = 'verify' | 'execute' | 'reconcile' | 'audit' | 'evolution_gate';
interface ExpiringAsset { id: string; kind: 'solution' | 'standing_grant'; expiresAt: string; drifted: boolean }
export type ProtectedRunner = (
  { publicKey: string; publicKeys?: Record<string, string> } |
  { publicKey?: string; publicKeys: Record<string, string> }
) & {
  issuer: string;
  projectId: number;
  protectedRef: string;
  close?: () => Promise<void>;
  environment: string;
  // Protected providers bind OIDC identity and independently recheck access to the frozen objects.
  candidate(inputs: PipelineInputs, token: string): Promise<EffectBatch>;
  verifier(inputs: PipelineInputs, token: string): Promise<IndependentVerifier>;
  authorizedGateway(inputs: PipelineInputs, token: string): Promise<ProtectedEffectGateway>;
  pendingGateways(scope: string | undefined, token: string): Promise<Map<string, ProtectedEffectGateway>>;
  inventory(token: string): Promise<ExpiringAsset[]>;
  revokeEligibility(asset: ExpiringAsset, token: string): Promise<void>;
  currentRevision(mrIid: number, token: string): Promise<Revision>;
  evolutionGate(revision: Revision, token: string): Promise<boolean>;
}

export async function runProtectedJob(job: Job, raw: PipelineInputs, token: string, runner: ProtectedRunner) {
  const inputs = pipelineInputs.parse(raw);
  const claims = verifyOidcWorkloadToken(token, {
    expectedIssuer: z.url().parse(runner.issuer), expectedAudience: 'detent:' + job,
    expectedProjectId: runner.projectId, expectedProtectedRef: runner.protectedRef,
    expectedEnvironment: job === 'execute' ? z.string().min(1).parse(runner.environment) : undefined,
    verifySignature: (input, sig, { alg, kid }) => {
      if (alg !== 'RS256') return false;
      let key = runner.publicKey;
      if (runner.publicKeys !== undefined) {
        if (!kid || !Object.hasOwn(runner.publicKeys, kid)) return false;
        key = runner.publicKeys[kid];
      }
      return !!key && verify('RSA-SHA256', Buffer.from(input), key, sig);
    },
  });
  const scheduled = claims.pipeline_source === 'schedule';
  if (scheduled ? !['audit', 'reconcile'].includes(job) || inputs.purpose !== 'default'
    : claims.pipeline_source !== 'api' || inputs.purpose !== job) throw Error('JOB_SOURCE_DENIED');

  if (job === 'reconcile') {
    const scope = scheduled ? undefined : inputs.resource_scope || undefined;
    return runScheduledReconciliation(await runner.pendingGateways(scope, token));
  }
  if (job === 'audit') {
    const revoked = [];
    for (const asset of await runner.inventory(token)) {
      if (asset.drifted === false && Date.parse(asset.expiresAt) > Date.now()) continue;
      await runner.revokeEligibility(asset, token);
      revoked.push({ id: asset.id, kind: asset.kind });
    }
    return { revoked };
  }
  if (job === 'evolution_gate') {
    const revision = await runner.currentRevision(inputs.mr_iid!, token);
    if (revision.mrIid !== inputs.mr_iid || revisionDigest(revision) !== inputs.change_digest)
      throw Error('MR_REVISION_DRIFTED');
    if (await runner.evolutionGate(revision, token) !== true) throw Error('EVOLUTION_GATE_DENIED');
    return revision;
  }
  const batch = batchSchema.parse(await runner.candidate(inputs, token));
  if (batch.issueRef !== inputs.issue_ref || batch.resourceScope !== inputs.resource_scope ||
      fingerprints(batch).changeDigest !== inputs.change_digest) throw Error('FROZEN_CHANGE_MISMATCH');
  if (job === 'verify') {
    const report = (await runner.verifier(inputs, token)).verify(batch);
    if (!report.passed || report.verifierMutationScore !== '5/5' || report.changeDigest !== inputs.change_digest)
      throw Error('VERIFICATION_REQUIRED');
    return report;
  }
  const gateway = await runner.authorizedGateway(inputs, token);
  return gateway.executeGrant({ grantId: inputs.grant_id!, batch });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // Installed read-only by the protected Runner owner. Never load a provider from an MR or pipeline input.
  const provider = 'file:///etc/detent/runner.mjs';
  const { default: runner } = await import(provider);
  try {
    const job = z.enum(['verify', 'execute', 'reconcile', 'audit', 'evolution_gate']).parse(process.argv[2]);
    const env = process.env;
    const inputs = pipelineInputs.parse({
      purpose: env.DETENT_PURPOSE, issue_ref: env.DETENT_ISSUE_REF, unit_id: env.DETENT_UNIT_ID,
      resource_scope: env.DETENT_RESOURCE_SCOPE, change_digest: env.DETENT_CHANGE_DIGEST,
      grant_id: env.DETENT_GRANT_ID, mr_iid: job === 'evolution_gate' ? Number(process.argv[3]) : 0, service: env.DETENT_SERVICE,
      target_env: env.DETENT_TARGET_ENV,
    });
    // The lock and the effective scope must agree even in the presence of higher-precedence CI variables.
    if (job === 'execute' && inputs.resource_scope !== process.argv[3]) throw Error('RESOURCE_LOCK_MISMATCH');
    const result = await runProtectedJob(job, inputs, z.string().min(1).parse(env.DETENT_OIDC_TOKEN), runner);
    writeFileSync('detent-evidence.json', JSON.stringify(result), { flag: 'wx', mode: 0o600 });
  } finally {
    await runner.close?.();
  }
}
