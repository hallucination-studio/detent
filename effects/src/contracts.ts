import { parse } from 'yaml';
import { z } from 'zod';
import { artifactRules, validateArtifactPublish } from './families/artifact-publish.js';
import { dataRules, validateDataPatch } from './families/data-patch.js';
import { externalRules, validateExternalInvoke } from './families/external-invoke.js';
import { gitRules, validateGitPropose } from './families/git-propose.js';
import { infraRules, validateInfraApply } from './families/infra-apply.js';
import { jobRules, validateBoundedJob } from './families/job-run-bounded.js';
import { pointerRules, validatePointerSwitch } from './families/pointer-switch.js';
import type { EffectEnvelope } from './families/types.js';

const ladder = ['public', 'internal', 'confidential', 'restricted'] as const;
export const classificationSchema = z.enum(ladder);
export type Classification = z.infer<typeof classificationSchema>;
const id = z.string().min(1);
export const resourceOwnerSchema = z.strictObject({
  resourceScope: id, owner: id, riskTier: z.enum(['T3-A', 'T3-B', 'T4']),
  dataClassification: classificationSchema, destinationMaxClassification: classificationSchema,
  authoritySensitiveKeys: z.array(id), invariants: z.array(id),
  baseline: id, recovery: id, indirectEffects: z.array(id), unknowns: z.array(id),
  families: z.strictObject({
    'git.propose': gitRules.optional(), 'artifact.publish': artifactRules.optional(),
    'pointer.switch': pointerRules.optional(), 'data.patch': dataRules.optional(),
    'infra.apply': infraRules.optional(), 'job.run_bounded': jobRules.optional(),
    'external.invoke': externalRules.optional(),
  }).refine(rules => Object.values(rules).some(Boolean)),
});
export type ResourceOwnerContract = z.infer<typeof resourceOwnerSchema>;

export function parseResourceOwnerContract(yaml: string): ResourceOwnerContract {
  return resourceOwnerSchema.parse(parse(yaml, { maxAliasCount: 0 }));
}

export function enforceInfoFlow(input: {
  dataClassification: Classification;
  destinationMaxClassification: Classification;
  issueAudienceMaxClassification: Classification;
}) {
  const from = ladder.indexOf(input.dataClassification);
  if (from < 0 || from > ladder.indexOf(input.destinationMaxClassification)) throw Error('INFO_FLOW_DENIED');
  if (from > ladder.indexOf(input.issueAudienceMaxClassification)) throw Error('AUDIENCE_CEILING_EXCEEDED');
}

// Inspect structured capabilities, paths and write keys. No natural-language intent is interpreted here.
const authorityKeys = new Set([
  'iam', 'iamgrant', 'identity', 'createidentity', 'role', 'roles', 'rolebinding', 'permissions', 'privileged',
  'expandprivilege', 'networkegress', 'networkexposure', 'exposenetwork', 'ingress', 'publicaccess',
  'registerrunner', 'runner', 'runners', 'registertrust', 'trust', 'trustregistration', 'admin', 'isadmin',
]);
const normalize = (key: string) => key.toLowerCase().replace(/[-_ .]/g, '');

export function detectAuthorityDelta(envelope: EffectEnvelope, contract: ResourceOwnerContract) {
  const reasons = new Set<string>(envelope.authorityChanges);
  const sensitive = new Set(contract.authoritySensitiveKeys.map(normalize));
  function inspect(key: string) {
    if (sensitive.has(normalize(key))) reasons.add('SENSITIVE_KEY');
    for (const segment of key.split(/[/:]/)) {
      const name = normalize(segment);
      if (authorityKeys.has(name)) reasons.add('CAPABILITY_' + name.toUpperCase());
      if (sensitive.has(name)) reasons.add('SENSITIVE_KEY');
    }
  }
  const p = envelope.payload;
  switch (envelope.family) {
    case 'git.propose':
      envelope.payload.paths.forEach(inspect);
      inspect(envelope.payload.ref);
      break;
    case 'artifact.publish':
      inspect(envelope.payload.namespace);
      if (envelope.payload.visibility === 'public') reasons.add('PUBLIC_ACCESS');
      break;
    case 'pointer.switch': inspect(envelope.payload.key); break;
    case 'data.patch':
      for (const row of envelope.payload.rows) Object.keys(row.changes).forEach(inspect);
      break;
    case 'infra.apply':
      for (const resource of envelope.payload.resources) {
        inspect(resource.id);
        inspect(resource.action);
      }
      break;
    case 'job.run_bounded':
      envelope.payload.ioScope.forEach(inspect);
      if (envelope.payload.networkEgress) reasons.add('NETWORK_EGRESS');
      if (envelope.payload.dbWrite) reasons.add('DB_WRITE');
      break;
    case 'external.invoke':
      inspect(envelope.payload.path);
      inspect(envelope.payload.schemaId);
      for (const [key, value] of Object.entries(envelope.payload.body)) {
        inspect(key);
        if (typeof value === 'string' && ['action','operation','key'].includes(key)) inspect(value);
      }
      break;
  }
  Object.keys(p).filter(k => sensitive.has(normalize(k))).forEach(inspect);
  return { deltaAuthority: reasons.size > 0, reasons: [...reasons] };
}

export function validateFamily(item: EffectEnvelope, contract: ResourceOwnerContract,
  hasSeparateGrant?: (family: 'data.patch' | 'external.invoke') => boolean) {
  const rules = contract.families;
  if (!rules[item.family]) throw Error('FAMILY_DENIED');
  switch (item.family) {
    case 'git.propose': return validateGitPropose(item.payload, rules[item.family]!);
    case 'artifact.publish': return validateArtifactPublish(item.payload, rules[item.family]!);
    case 'pointer.switch': return validatePointerSwitch(item.payload, rules[item.family]!);
    case 'data.patch': return validateDataPatch(item.payload, rules[item.family]!);
    case 'infra.apply': return validateInfraApply(item.payload, rules[item.family]!);
    case 'job.run_bounded': return validateBoundedJob(item.payload, rules[item.family]!, hasSeparateGrant);
    case 'external.invoke': return validateExternalInvoke(item.payload, rules[item.family]!);
    default: throw Error('FAMILY_DENIED');
  }
}
