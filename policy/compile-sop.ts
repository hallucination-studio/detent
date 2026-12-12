import { matchesGlob, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stringify } from 'yaml';
import { z } from 'zod';
import {
  requireSop,
  verifyResolvedSop,
  decodeYaml,
  readProtected,
  type VerifyOptions,
  type Sop,
  stageTier,
} from '../constitution/verify-sop-dag.js';
import {
  createReleaseManifest,
  freezeActive,
  manifestSha256,
  verifyRelease,
  loadPolicy,
  stageForTier,
  prodTargetForService,
  resolveEffectiveSop,
  resolveLockDomain,
  type Policy,
  type Approval,
  type ReleaseFacts,
} from './release.js';

const runInput = z.strictObject({
  projectId: z.number().int().positive(),
  issueIid: z.number().int().positive(),
  proposalNoteId: z.number().int().positive(),
  manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type PipelineInput = z.infer<typeof runInput>;

export function compileSop(
  path: string,
  options: VerifyOptions & { target?: string; input?: PipelineInput; policy?: Policy } = {},
): string {
  const root = options.root ?? process.cwd();
  const policy = options.policy ?? loadPolicy(root);
  const { path: resolvedPath, sop } = options.service && !path
    ? resolveEffectiveSop(root, options.service, policy)
    : { path, sop: requireSop(path, options) };
  const service = options.service ?? sop.service;
  if (options.input && sop.mode === 'shadow') throw Error('experiment cannot be a live SOP');
  if (options.input && !service) throw Error('service_required');
  if (sop.service && sop.service !== service && sop.mode !== 'shadow') throw Error('sop_service_mismatch');
  const contract = service ? policy.environments.services[service] : undefined;
  if (service && !contract?.targets) throw Error('unknown_service');
  const target = options.target ?? (contract ? prodTargetForService(contract) : 'prod');
  if (!target || (contract && !Object.hasOwn(contract.targets, target))) throw Error('unknown_target');
  const config = contract?.targets[target];
  const tier = config?.tier ?? (target === 'prod' ? 'prod' : target === 'dev' ? 'dev' : 'pre_prod');
  const name = service ?? 'blueprint';
  const lockDomain = config ? resolveLockDomain(name, target, config) : 'blueprint/' + target;
  const mutation = stageForTier(sop, tier);
  const included = new Set<string>();
  function include(id: string) {
    if (included.has(id)) return;
    included.add(id);
    for (const need of sop.stages.find((s) => s.id === id)!.needs) include(need);
  }
  include(mutation.id);
  const stages = sop.stages.filter((s) => included.has(s.id));
  const pipeline: Record<string, unknown> = {
    workflow: {
      rules: [
        {
          if: '$CI_PIPELINE_SOURCE == "parent_pipeline" && $CI_COMMIT_REF_PROTECTED == "true" && $CI_COMMIT_REF_NAME == $CI_DEFAULT_BRANCH',
        },
      ],
    },
    default: {
      image: 'node:26.15.0',
      tags: ['detent-protected'],
      before_script: ['node scripts/ensure-deps.ts'],
      interruptible: false,
    },
    stages: ['delivery'],
    variables: {
      DETENT_SOP_PATH: resolvedPath,
      TARGET_SERVICE: name,
      DETENT_LOCK_DOMAIN: lockDomain,
      TARGET_ENV: target,
      ...(options.input ? { DETENT_INPUT: JSON.stringify(runInput.parse(options.input)) } : {}),
    },
  };
  for (const stage of stages) {
    const template = z
      .strictObject({ script: z.array(z.string()), artifacts: z.unknown() })
      .parse(decodeYaml(readProtected(root, 'policy/blocks/' + stage.uses.slice(6) + '.yml')));
    const deploy = stage.id === mutation.id;
    const approval = stage.uses === 'block/human_approval_gate';
    pipeline['detent_' + stage.id] = {
      ...template,
      stage: 'delivery',
      needs: stage.needs.map((n) => ({ job: 'detent_' + n, artifacts: true })),
      variables: { DETENT_STAGE: stage.id },
      ...(deploy || approval
        ? {
            environment: {
              name: `${name}/${target}`,
              action: deploy ? 'start' : 'prepare',
              deployment_tier:
                tier === 'prod' ? 'production' : tier === 'dev' ? 'development' : 'staging',
            },
          }
        : {}),
      ...(approval ? { when: 'manual', allow_failure: false } : {}),
      ...(deploy ? { resource_group: 'deploy-' + lockDomain } : {}),
    };
  }
  // Canary promotion, monitoring and any compensating rollback are one protected resource-group job.
  // Releasing that lock between observation and rollback could undo a newer deployment.
  const yaml = stringify(pipeline);
  const child = decodeYaml(yaml) as Record<
    string,
    {
      needs: { job: string; artifacts: boolean }[];
      resource_group?: string;
      when?: string;
      allow_failure?: boolean;
      environment?: { name: string };
    }
  >;
  for (const stage of stages) {
    const job = child['detent_' + stage.id]!;
    if (
      JSON.stringify(job.needs) !==
      JSON.stringify(stage.needs.map((n) => ({ job: 'detent_' + n, artifacts: true })))
    )
      throw Error('compiled evidence path changed');
    if (stage.uses === 'block/human_approval_gate' && (job.when !== 'manual' || job.allow_failure !== false))
      throw Error('compiled approval is optional');
    if (
      stage.id === mutation.id &&
      (job.resource_group !== 'deploy-' + lockDomain ||
        job.environment?.name !== `${name}/${target}`)
    )
      throw Error('compiled deployment lost lock or environment');
  }
  return yaml;
}
function graph(sop: Sop) {
  function parameters(stage: Sop['stages'][number]) {
    if (stage.uses === 'block/human_approval_gate') return ' · approvals ≥ ' + stage.with.min_approvals;
    if (stageTier(stage) === 'prod')
      return ' · ' + (stage.with.steps as number[]).join('% → ') + '% · ' + stage.with.bake_minutes + ' min';
    if (stage.uses === 'block/blast_radius_scan' && sop.freeze_windows.length)
      return ' · ' + sop.freeze_windows.map((w) => w.cron.split(' ')[1] + ' ' + w.tz).join(', ');
    if (stage.with.evidence_ttl) return ' · TTL ' + stage.with.evidence_ttl;
    return '';
  }
  const nodes = sop.stages.map(
    (s) => `  ${s.id}["${s.id} · ${s.uses}${stageTier(s) ? ' · ' + stageTier(s) : ''}${parameters(s)}"]`,
  );
  const edges = sop.stages.flatMap((s) => s.needs.map((n) => `  ${n} --> ${s.id}`));
  return ['```mermaid', 'flowchart LR', ...nodes, ...edges, '```'].join('\n');
}
export function renderSopMermaidDiff(before: Sop, after: Sop): string {
  const detail = (s: Sop) =>
    JSON.stringify(
      {
        freeze_windows: s.freeze_windows,
        risk_escalation: s.risk_escalation,
        parameters: s.stages.map((n) => [n.id, n.with]),
      },
      null,
      2,
    );
  return [
    '### Before',
    graph(before),
    '### After',
    graph(after),
    '<details><summary>Policy parameters</summary>',
    '',
    'Before',
    '```json',
    detail(before),
    '```',
    'After',
    '```json',
    detail(after),
    '```',
    '</details>',
  ].join('\n');
}
const fixtureSchema = z
  .array(
    z.strictObject({
      name: z.string(),
      scenario: z.enum(['normal', 'ddl-single', 'ddl-approved', 'missing', 'expired', 'drift', 'unapproved']),
      allow: z.boolean(),
    }),
  )
  .min(1);
export type ShadowFixtures = z.infer<typeof fixtureSchema>;
export interface BoundaryCheck {
  name: string;
  pass: boolean;
  detail: string;
}
export interface ShadowReplayReport {
  passed: boolean;
  results: { name: string; expected: boolean; allowed: boolean; pass: boolean; reason: string }[];
  boundary_checks: BoundaryCheck[];
}
export function renderReplayCounts(report: ShadowReplayReport) {
  const count = (checks: { pass: boolean }[]) => checks.filter((c) => c.pass).length + '/' + checks.length;
  return count(report.results) + (report.boundary_checks.length ? '，边界核验 ' + count(report.boundary_checks) : '');
}

const replayDay = Date.UTC(2026, 0, 10);
function unfrozenTime(sop: Sop, fallback: Date) {
  for (let hour = 0; hour < 48; hour++) {
    const time = new Date(replayDay + hour * 3_600_000);
    if (!freezeActive(sop, time)) return time;
  }
  return fallback;
}

function localHour(timeZone: string, hour: number) {
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone, day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  // Search both sides of local midnight and account for fractional UTC offsets.
  for (let h = -24; h < 48; h++) {
    const time = replayDay + h * 3_600_000;
    const parts = clock.formatToParts(time);
    const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    if (part('day') === 10 && part('hour') === hour)
      return new Date(time - part('minute') * 60_000);
  }
  throw Error('missing local replay hour');
}

function replayError(error: unknown) {
  return error instanceof z.ZodError ? 'invalid_evidence' : error instanceof Error ? error.message : 'invalid_policy';
}
export function runShadowReplay(
  sop: Sop,
  fixtures?: ShadowFixtures,
  root = process.cwd(),
  options: { service?: string; target?: string } = {},
): ShadowReplayReport {
  const proofResult = verifyResolvedSop(sop, root);
  if (!proofResult.ok)
    return {
      passed: false,
      results: [
        { name: 'constitution', expected: true, allowed: false, pass: false, reason: proofResult.message },
      ],
      boundary_checks: [],
    };
  const cases = fixtureSchema.parse(
    fixtures ?? JSON.parse(readProtected(root, 'policy/fixtures/shadow.json')),
  );
  const policy = loadPolicy(root);
  const services = policy.environments.services;
  const service = options.service ?? sop.service ??
    Object.keys(services).sort().find((s) => prodTargetForService(services[s]));
  if (!service || !services[service]?.targets) throw Error('unknown_service');
  const target = options.target ?? prodTargetForService(services[service]);
  if (!target || !Object.hasOwn(services[service].targets, target)) throw Error('unknown_target');
  const { requires, dependencies } = services[service].targets[target];
  if (sop.mode === 'shadow') sop = { ...sop, service };
  const baseline = new Date('2026-01-10T04:00:00Z');
  const unfrozenNow = unfrozenTime(sop, baseline);
  const now = freezeActive(sop, baseline) ? unfrozenNow : baseline;
  const sha = 'a'.repeat(40),
    digest = 'sha256:' + 'b'.repeat(64),
    base = 'c'.repeat(40);
  const request = {
    projectId: 1,
    issueIid: 320,
    speakerId: 99,
    service,
    target_env: target,
    git_sha: sha,
    image_digest: digest,
    linked_issues: [],
  };
  function factsAt(time: Date, ddl: boolean): ReleaseFacts {
    const proof = {
      sha,
      digest,
      green: true as const,
      url: 'https://gitlab.example/fixture/-/jobs/1',
      finished_at: time.toISOString(),
      job_id: 1,
    };
    return {
      protected_sha: sha,
      build: proof,
      staging: proof,
      pre_env_evidence: Object.fromEntries(requires.map((env) => [env, proof])),
      dependency_receipts: dependencies?.map((dep) => ({
        ...dep, git_sha: sha, artifact_digest: digest, job_id: proof.job_id, url: proof.url,
        verified_at: proof.finished_at, expires_at: new Date(time.getTime() + 3_600_000).toISOString(),
      })),
      expected_prod_base_sha: base,
      changed_paths: ddl ? ['migrations/new.sql'] : ['src/view.ts'],
      gitlab_freeze: false,
    };
  }
  function replayAt(candidate: Sop, time: Date, scenario: ShadowFixtures[number]['scenario']) {
    const facts = factsAt(time, scenario.startsWith('ddl'));
    try {
      const manifest = createReleaseManifest(candidate, policy, request, facts, time);
      const hash = manifestSha256(manifest);
      const eligible = [
        ...new Set(manifest.required_roles.flatMap((role) => policy.approvers.roles[role] ?? [])),
      ];
      const names =
        scenario === 'unapproved'
          ? []
          : scenario === 'ddl-single'
            ? eligible.slice(0, 1)
            : eligible;
      const approvals: Approval[] = names.map((username, i) => ({
        username,
        userId: i + 1,
        active: true,
        bot: false,
        manifest_sha256: hash,
      }));
      if (scenario === 'missing') {
        facts.staging = null;
        facts.pre_env_evidence = {};
      }
      if (scenario === 'expired') {
        const expired = { ...facts.build, finished_at: '2025-01-01T00:00:00Z' };
        facts.staging = expired;
        facts.pre_env_evidence = Object.fromEntries(requires.map((env) => [env, expired]));
      }
      if (scenario === 'drift') facts.expected_prod_base_sha = 'd'.repeat(40);
      verifyRelease(candidate, policy, manifest, hash, facts, approvals, time);
      return { allowed: true, reason: 'accepted' };
    } catch (e) {
      return { allowed: false, reason: replayError(e) };
    }
  }
  const results = cases.map((test) => {
    const { allowed, reason } = replayAt(sop, now, test.scenario);
    return { name: test.name, expected: test.allow, allowed, pass: allowed === test.allow, reason };
  });

  const boundary_checks: BoundaryCheck[] = [];
  function check(name: string, evaluate: () => Pick<BoundaryCheck, 'pass' | 'detail'>) {
    try {
      boundary_checks.push({ name, ...evaluate() });
    } catch (error) {
      boundary_checks.push({ name, pass: false, detail: replayError(error) });
    }
  }
  const canary = sop.stages.find((s) => stageTier(s) === 'prod');
  if (canary) {
    const highRiskSteps = [5, 25, 100];
    const percentages = (steps: number[]) => steps.map((n) => n + '%').join(' → ');
    check('prod_rollout_default', () => {
      const normal = createReleaseManifest(sop, policy, request, factsAt(unfrozenNow, false), unfrozenNow);
      const base = canary.with.steps as number[];
      const expected = sop.risk !== 'high' ? base :
        base.length <= highRiskSteps.length && base.every((n, i) => highRiskSteps[i] <= n)
          ? highRiskSteps : [...new Set([...base, ...highRiskSteps])].sort((a, b) => a - b);
      return {
        pass: JSON.stringify(normal.rollout) === JSON.stringify(expected),
        detail: percentages(normal.rollout),
      };
    });
    check('prod_rollout_ddl_escalation', () => {
      const ddl = createReleaseManifest(sop, policy, request, factsAt(unfrozenNow, true), unfrozenNow);
      return {
        pass: ddl.risk_tier === 'high' && ddl.min_approvals >= 2 &&
          ['dba', 'tech-lead'].every((role) => ddl.required_roles.includes(role)) &&
          highRiskSteps.every((step) => ddl.rollout.includes(step)),
        detail: percentages(ddl.rollout),
      };
    });
  }
  for (const [idx, w] of sop.freeze_windows.entries()) {
    check('freeze_window_' + (idx + 1), () => {
      const [start, end] = w.cron.split(' ')[1].split('-').map(Number);
      const isolated = { ...sop, freeze_windows: [w] };
      const entry = localHour(w.tz, start);
      const exit = localHour(w.tz, end);
      const before = (time: Date) => new Date(time.getTime() - 60_000);
      const pass = !freezeActive(isolated, before(entry)) && freezeActive(isolated, entry) &&
        freezeActive(isolated, before(exit)) && !freezeActive(isolated, exit) &&
        (w.allow_break_glass || (
          replayAt(isolated, entry, 'normal').reason === 'deployment_frozen' &&
          replayAt(isolated, exit, 'normal').allowed
        ));
      const detail = `${w.tz} [${start}:00, ${end}:00) boundary (${start === 0 ? 23 : start - 1}:59 open → ${start}:00 frozen → ${end - 1}:59 frozen → ${end}:00 open)`;
      return { pass, detail };
    });
  }
  for (const [index, rule] of sop.risk_escalation.entries()) {
    check('risk_escalation_' + (index + 1), () => {
      const patterns = rule.when.diff_matches;
      const sample = patterns[0].replaceAll('**', 'nested').replaceAll('*', 'item');
      const control = ['docs/non-matching-control.txt', 'control.txt', '.detent/control.txt']
        .find((path) => !patterns.some((pattern) => matchesGlob(path, pattern)));
      if (!matchesGlob(sample, patterns[0]) || !control) throw Error('missing risk boundary sample');
      const isolated = { ...sop, risk_escalation: [rule] };
      const simulate = (path: string) => createReleaseManifest(isolated, policy, request,
        { ...factsAt(unfrozenNow, false), changed_paths: [path] }, unfrozenNow);
      const hit = simulate(sample);
      const thresholds = rule.override_auto_rollback_on;
      const pass = hit.escalation_flags.includes('sop_path') &&
        !simulate(control).escalation_flags.includes('sop_path') &&
        rule.add_approvers.every((role) => hit.required_roles.includes(role.slice(5))) &&
        hit.min_approvals >= (rule.min_approvals ?? 2) &&
        hit.bake_minutes >= (rule.override_bake_minutes ?? 0) &&
        rule.override_rollout.every((step, i) => hit.rollout[i] <= step) &&
        hit.auto_rollback_on.error_rate_gt <= (thresholds?.error_rate_gt ?? Infinity) &&
        hit.auto_rollback_on.p99_ms_gt <= (thresholds?.p99_ms_gt ?? Infinity);
      return { pass, detail: sample + ' vs ' + control };
    });
  }
  return {
    passed: results.every((r) => r.pass) && boundary_checks.every((b) => b.pass),
    results,
    boundary_checks,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const input = process.env.DETENT_INPUT ? runInput.parse(JSON.parse(process.env.DETENT_INPUT)) : undefined;
  const slug = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
  const delivery = process.env.DETENT_PURPOSE === 'delivery' || process.env.DETENT_SERVICE !== undefined;
  const service = delivery ? slug.parse(process.env.DETENT_SERVICE) : undefined;
  const target = !delivery && process.argv[2] && process.env.TARGET_ENV === undefined
    ? undefined : slug.parse(process.env.TARGET_ENV);
  process.stdout.write(compileSop(process.argv[2] ?? '', { service, target, input }));
}
