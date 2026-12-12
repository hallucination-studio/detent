import { readFileSync, realpathSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseDocument, visit, isAlias } from 'yaml';
import { z } from 'zod';

const id = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
const role = z.enum(['role:dba', 'role:tech-lead', 'role:prod_approver', 'role:on-call']);
const percentages = z
  .array(z.number().int().min(1).max(100))
  .min(2)
  .max(8)
  .refine((xs) => xs.at(-1) === 100 && xs.every((v, i) => i === 0 || xs[i - 1]! < v), 'invalid rollout');
const params = {
  suite: id,
  ttl: z.string().regex(/^(?:[1-9]|1[0-9]|2[0-4])h$/),
  approvals: z.number().int().min(1).max(8),
  enabled: z.literal(true),
  percentages,
  minutes: z.number().int().min(1).max(120),
  thresholds: z.strictObject({
    error_rate_gt: z.number().positive().max(0.05),
    p99_ms_gt: z.number().int().positive().max(10000),
  }),
};
const parameterKind = z.enum(Object.keys(params) as [keyof typeof params, ...(keyof typeof params)[]]);
const guarantee = z.enum([
  'protected_sha',
  'image_digest',
  'smoke_evidence',
  'risk_scan',
  'expected_prod_base_sha',
  'approval',
  'resource_group',
  'reconcile_before_send',
  'rollback_anchor',
]);
export const securityTier = z.enum(['dev', 'pre_prod', 'prod']);
export type SecurityTier = z.infer<typeof securityTier>;
const tier = z.enum(['dev', 'staging', 'prod']);
export type Environment = z.infer<typeof tier>;
const record = z.record(id, z.unknown());
const stageSchema = z.strictObject({
  id,
  uses: z.string().regex(/^block\/[a-z][a-z0-9_]{0,62}$/),
  env: tier.optional(),
  tier: securityTier.optional(),
  autonomy: z.literal('agent_loop').optional(),
  needs: z.array(id).max(8).optional(),
  with: record.default({}),
});
const riskRule = z.strictObject({
  when: z.strictObject({
    diff_matches: z
      .array(z.string().regex(/^(?!\/)(?!.*\.\.)[\w.*\/-]{1,180}$/))
      .min(1)
      .max(32),
  }),
  add_approvers: z.array(role).min(1),
  override_rollout: percentages,
  min_approvals: params.approvals.optional(),
  override_bake_minutes: params.minutes.optional(),
  override_auto_rollback_on: params.thresholds.optional(),
});
const window = z.strictObject({
  cron: z
    .string()
    .regex(/^0 (?:[01]?[0-9]|2[0-3])-(?:[01]?[0-9]|2[0-3]) \* \* \*$/)
    .refine((s) => {
      const [start, end] = s.split(' ')[1]!.split('-').map(Number);
      return start! < end!;
    }, 'freeze hours must ascend'),
  tz: z
    .string()
    .max(80)
    .refine((v) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: v });
        return true;
      } catch {
        return false;
      }
    }),
  allow_break_glass: z.boolean(),
});
const sourceSchema = z.strictObject({
  apiVersion: z.literal('detent.sop/v1'),
  extends: z
    .string()
    .regex(/^sop\/(?:blueprints|services)\/[a-z0-9_-]+\.sop\.yml$/)
    .optional(),
  service: id.optional(),
  mode: z.enum(['default', 'scoped', 'shadow']).optional(),
  baseline_sop_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  scope: z.array(id).min(1).max(64).optional(),
  risk: z.enum(['normal', 'high']).optional(),
  break_glass: z
    .strictObject({
      required_label: z.literal('severity::P0'),
      required_role: z.literal('on-call'),
      retrospective_hours: z.literal(24),
    })
    .optional(),
  stages: z.array(stageSchema).min(1).max(8).optional(),
  overrides: z.record(id, record).optional(),
  risk_escalation: z.array(riskRule).max(32).optional(),
  freeze_windows: z.array(window).max(32).optional(),
});
type Source = z.infer<typeof sourceSchema>;
export type Stage = z.infer<typeof stageSchema> & { needs: string[] };
export function stageTier(stage: Pick<Stage, 'env' | 'tier'>): SecurityTier | undefined {
  return stage.tier ?? (stage.env === 'staging' ? 'pre_prod' : stage.env);
}
export interface Sop {
  apiVersion: 'detent.sop/v1';
  service?: string;
  mode?: 'default' | 'scoped' | 'shadow';
  baseline_sop_sha256?: string;
  scope?: string[];
  risk: 'normal' | 'high';
  break_glass?: Source['break_glass'];
  stages: Stage[];
  risk_escalation: z.infer<typeof riskRule>[];
  freeze_windows: z.infer<typeof window>[];
}
const articles = z.strictObject({
  version: z.literal(1),
  articles: z.strictObject({
    approval: z.strictObject({
      minimum: z.literal(1),
      high_risk_minimum: z.literal(2),
      forbid_self_approve: z.literal(true),
    }),
    isolation: z.strictObject({
      inline_commands: z.literal(false),
      credential_passthrough: z.literal(false),
    }),
    evidence: z.tuple([
      z.literal('protected_sha'),
      z.literal('image_digest'),
      z.literal('staging_green'),
      z.literal('evidence_ttl'),
      z.literal('expected_prod_base_sha'),
    ]),
    deployment: z.tuple([
      z.literal('resource_group'),
      z.literal('reconcile_before_send'),
      z.literal('rollback_anchor'),
    ]),
  }),
});
const catalogSchema = z.record(
  z.string().regex(/^block\/[a-z_]+$/),
  z.strictObject({
    environments: z.array(z.enum(['none', 'dev', 'staging', 'pre_prod', 'prod'])).min(1),
    parameters: z.record(id, parameterKind),
    guarantees: z.array(guarantee),
  }),
);
export function readProtected(root: string, path: string): string {
  const base = realpathSync(root);
  const full = resolve(base, path);
  const local = relative(base, full);
  if (!local || local.startsWith('..') || isAbsolute(local) || realpathSync(full) !== full)
    throw Error('invalid protected path');
  return readFileSync(full, 'utf8');
}
export function decodeYaml(input: string): unknown {
  if (Buffer.byteLength(input) > 128_000) throw Error('YAML size limit');
  const doc = parseDocument(input, { strict: true, uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw Error('invalid YAML');
  visit(doc, (_, node) => {
    if (isAlias(node) || (node && typeof node === 'object' && 'tag' in node && node.tag))
      throw Error('aliases and tags are forbidden');
  });
  return doc.toJS({ maxAliasCount: 0 });
}
export interface VerifyOptions {
  root?: string;
  content?: string;
  service?: string;
}
export interface Violation {
  ok: false;
  reason: 'constitution_violation' | 'missing_block';
  violated_articles: number[];
  missing_blocks: string[];
  message: string;
}
export type Verification = { ok: true; sop: Sop } | Violation;
class Rejection extends Error {
  constructor(
    readonly articles: number[],
    message: string,
    readonly blocks: string[] = [],
  ) {
    super(message);
  }
}
function merge(
  path: string,
  root: string,
  content: string | undefined,
  parents: Set<string>,
  effectiveFor?: string,
): Sop {
  if (
    !/^sop\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.sop\.yml$/.test(path) ||
    parents.has(path) ||
    parents.size > 8
  )
    throw Error('invalid SOP path or cyclic inheritance');
  parents.add(path);
  const source = sourceSchema.parse(decodeYaml(content ?? readProtected(root, path)));
  const isExperiment = /^sop\/experiments\/[a-z0-9][a-z0-9_-]*\.sop\.yml$/.test(path);
  if (source.mode === 'shadow' && !isExperiment) throw Error('shadow mode must live under sop/experiments/');
  if (path.startsWith('sop/experiments/') && (!isExperiment || source.mode !== 'shadow'))
    throw Error('experiments must use shadow mode');
  if (source.baseline_sop_sha256 && source.mode !== 'shadow') throw Error('baseline requires shadow rollout');
  const base = source.extends ? merge(source.extends, root, undefined, parents, effectiveFor) : undefined;
  if (source.mode && source.mode !== 'default' && !source.extends)
    throw Error('gradual rollout requires a fallback blueprint');
  if (source.mode === 'scoped' && !source.scope) throw Error('scoped rollout requires explicit scope');
  if (source.scope && !['scoped', 'shadow'].includes(source.mode ?? ''))
    throw Error('scope requires scoped or shadow rollout');
  if (effectiveFor && base && source.mode === 'scoped' && !source.scope?.includes(effectiveFor))
    return { ...base, service: effectiveFor };
  const stages = source.stages ?? base?.stages;
  if (!stages?.length) throw Error('missing stages');
  for (const key of Object.keys(source.overrides ?? {}))
    if (!stages.some((s) => s.id === key)) throw Error('unknown overridden stage');
  return {
    apiVersion: source.apiVersion,
    mode: source.mode ?? base?.mode,
    ...(source.baseline_sop_sha256 && { baseline_sop_sha256: source.baseline_sop_sha256 }),
    scope: isExperiment ? source.scope : source.scope ?? base?.scope,
    service: source.service ?? base?.service,
    risk: source.risk ?? base?.risk ?? 'normal',
    break_glass: source.break_glass ?? base?.break_glass,
    stages: stages.map((stage, i) => ({
      ...stage,
      with: { ...stage.with, ...source.overrides?.[stage.id] },
      needs: stage.needs ?? (i ? [stages[i - 1]!.id] : []),
    })),
    risk_escalation: [...(base?.risk_escalation ?? []), ...(source.risk_escalation ?? [])],
    freeze_windows: source.freeze_windows ?? base?.freeze_windows ?? [],
  };
}

function prove(sop: Sop, root: string): void {
  articles.parse(decodeYaml(readProtected(root, 'constitution/articles.yml')));
  const catalog = catalogSchema.parse(decodeYaml(readProtected(root, 'policy/blocks/catalog.yml')));
  const absent = [...new Set(sop.stages.map((s) => s.uses).filter((b) => !Object.hasOwn(catalog, b)))];
  if (absent.length) throw new Rejection([], 'unregistered blocks', absent);
  for (const [block, def] of Object.entries(catalog)) {
    const template = decodeYaml(readProtected(root, 'policy/blocks/' + block.slice(6) + '.yml'));
    z.object({ script: z.array(z.string()).min(1) }).parse(template);
    if (!def.environments.length) throw Error('empty block capability');
  }
  const nodes = new Map(sop.stages.map((s) => [s.id, s]));
  if (nodes.size !== sop.stages.length) throw Error('duplicate stage');
  const proved = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  function walk(stage: Stage): Set<string> {
    const cached = proved.get(stage.id);
    if (cached) return cached;
    if (visiting.has(stage.id)) throw new Rejection([2], 'cycle in stage dependencies');
    visiting.add(stage.id);
    if (new Set(stage.needs).size !== stage.needs.length) throw new Rejection([2], 'duplicate dependency');
    const inputs = stage.needs.map((key) => {
      const parent = nodes.get(key);
      if (!parent) throw new Rejection([1, 3], 'missing prerequisite ' + key);
      return walk(parent);
    });
    // Intersection proves a property on every incoming path, including at joins.
    const safe = new Set([...(inputs[0] ?? [])].filter((f) => inputs.every((input) => input.has(f))));
    const block = catalog[stage.uses]!;
    const bound = stageTier(stage);
    if (
      (stage.env && stageTier({ env: stage.env }) !== bound) ||
      !block.environments.some((env) => (env === 'staging' ? 'pre_prod' : env) === (bound ?? 'none')) ||
      (stage.autonomy && bound !== 'dev' && bound !== 'pre_prod')
    )
      throw new Rejection([2], 'block environment mismatch');
    const shape = Object.fromEntries(
      Object.entries(block.parameters).map(([key, kind]) => [key, params[kind]]),
    );
    if (!z.strictObject(shape).safeParse(stage.with).success)
      throw new Rejection(
        stage.uses === 'block/human_approval_gate' ? [1] : [2],
        'invalid certified parameters for ' + stage.id,
      );
    if (bound === 'pre_prod' && !['protected_sha', 'image_digest'].every((v) => safe.has(v)))
      throw new Rejection([3], 'staging verification requires build attestation');
    if (
      stage.uses === 'block/human_approval_gate' &&
      !['staging_green', 'risk_scan'].every((v) => safe.has(v))
    )
      throw new Rejection([3], 'approval requires risk and staging evidence');
    if (
      stage.uses === 'block/human_approval_gate' &&
      sop.risk === 'high' &&
      Number(stage.with.min_approvals) < 2
    )
      throw new Rejection([1], 'high risk requires two approvals');
    if (bound === 'prod') {
      if (!safe.has('approval'))
        throw new Rejection([1], 'Article 1: production requires independent human approval on every path');
      if (
        !['protected_sha', 'image_digest', 'staging_green', 'expected_prod_base_sha', 'risk_scan'].every(
          (k) => safe.has(k),
        )
      )
        throw new Rejection([3], 'Article 3: incomplete evidence path');
      if (
        !['resource_group', 'reconcile_before_send', 'rollback_anchor'].every((k) =>
          block.guarantees.some((g) => g === k),
        )
      )
        throw new Rejection([4], 'Article 4: missing deployment guarantee');
    }
    // L1 may certify capabilities, but only the designated human gate can witness Article 1.
    if (stage.uses === 'block/human_approval_gate') {
      if (
        stage.with.forbid_self_approve !== true ||
        !params.approvals.safeParse(stage.with.min_approvals).success
      )
        throw new Rejection([1], 'Article 1: missing mandatory approval policy');
      if (block.guarantees.includes('approval')) safe.add('approval');
    }
    for (const fact of block.guarantees) if (fact !== 'approval') safe.add(fact);
    if (bound === 'pre_prod' && block.guarantees.includes('smoke_evidence')) safe.add('staging_green');
    visiting.delete(stage.id);
    proved.set(stage.id, safe);
    return safe;
  }
  for (const stage of sop.stages) walk(stage);
  // A release has a single target mutation under one resource_group, including its rollback.
  if (sop.stages.filter((s) => stageTier(s) === 'prod').length !== 1)
    throw new Rejection([4], 'exactly one production block required');
}
export function verifySop(path: string, options: VerifyOptions = {}): Verification {
  try {
    const root = options.root ?? process.cwd();
    const sop = merge(path, root, options.content, new Set());
    prove(sop, root);
    return { ok: true, sop };
  } catch (error) {
    const failure =
      error instanceof Rejection
        ? error
        : new Rejection([2], error instanceof Error ? error.message : 'invalid policy');
    return {
      ok: false,
      reason: failure.blocks.length ? 'missing_block' : 'constitution_violation',
      violated_articles: failure.articles,
      missing_blocks: failure.blocks,
      message: failure.message,
    };
  }
}
export function requireSop(path: string, options: VerifyOptions = {}): Sop {
  const result = verifySop(path, options);
  if (!result.ok) throw Error(JSON.stringify(result));
  if (result.sop.mode === 'shadow') return result.sop;
  const effectiveService = options.service ?? result.sop.service;
  if (options.content === undefined && effectiveService) {
    if (result.sop.service && result.sop.service !== effectiveService) throw Error('sop_service_mismatch');
    const root = options.root ?? process.cwd();
    const effective = merge(path, root, undefined, new Set(), effectiveService);
    prove(effective, root);
    return { ...effective, service: effective.service ?? effectiveService };
  }
  return result.sop;
}
export function verifyResolvedSop(sop: Sop, root = process.cwd()): Verification {
  return verifySop('sop/blueprints/replay.sop.yml', {
    root,
    content: JSON.stringify({ ...sop, mode: 'default', scope: undefined, baseline_sop_sha256: undefined }),
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = verifySop(process.argv[2] ?? '');
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
