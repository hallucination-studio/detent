import { resolve } from 'node:path';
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
  type Environment,
} from '../constitution/verify-sop-dag.js';
import {
  createReleaseManifest,
  manifestSha256,
  verifyRelease,
  loadPolicy,
  stageForTarget,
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
  options: VerifyOptions & { target?: Environment; input?: PipelineInput } = {},
): string {
  const sop = requireSop(path, options);
  const root = options.root ?? process.cwd();
  const target = options.target ?? 'prod';
  const mutation = stageForTarget(sop, target);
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
      before_script: ['npm ci --workspaces=false --ignore-scripts --no-audit --no-fund'],
      interruptible: false,
    },
    stages: ['delivery'],
    variables: {
      DETENT_SOP_PATH: path,
      TARGET_SERVICE: sop.service ?? 'orders',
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
              name: `${sop.service ?? 'orders'}/${target}`,
              action: deploy ? 'start' : 'prepare',
              deployment_tier:
                target === 'prod' ? 'production' : target === 'dev' ? 'development' : 'staging',
            },
          }
        : {}),
      ...(approval ? { when: 'manual', allow_failure: false } : {}),
      ...(deploy ? { resource_group: 'deploy-${TARGET_SERVICE}-${TARGET_ENV}' } : {}),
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
      (job.resource_group !== 'deploy-${TARGET_SERVICE}-${TARGET_ENV}' ||
        job.environment?.name !== `${sop.service ?? 'orders'}/${target}`)
    )
      throw Error('compiled deployment lost lock or environment');
  }
  return yaml;
}
function graph(sop: Sop) {
  function parameters(stage: Sop['stages'][number]) {
    if (stage.uses === 'block/human_approval_gate') return ' · approvals ≥ ' + stage.with.min_approvals;
    if (stage.env === 'prod')
      return ' · ' + (stage.with.steps as number[]).join('% → ') + '% · ' + stage.with.bake_minutes + ' min';
    if (stage.uses === 'block/blast_radius_scan' && sop.freeze_windows.length)
      return ' · ' + sop.freeze_windows.map((w) => w.cron.split(' ')[1] + ' ' + w.tz).join(', ');
    if (stage.with.evidence_ttl) return ' · TTL ' + stage.with.evidence_ttl;
    return '';
  }
  const nodes = sop.stages.map(
    (s) => `  ${s.id}["${s.id} · ${s.uses}${s.env ? ' · ' + s.env : ''}${parameters(s)}"]`,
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
export interface ShadowReplayReport {
  passed: boolean;
  results: { name: string; expected: boolean; allowed: boolean; pass: boolean; reason: string }[];
}
export function runShadowReplay(
  sop: Sop,
  fixtures?: ShadowFixtures,
  root = process.cwd(),
): ShadowReplayReport {
  const proofResult = verifyResolvedSop(sop, root);
  if (!proofResult.ok)
    return {
      passed: false,
      results: [
        { name: 'constitution', expected: true, allowed: false, pass: false, reason: proofResult.message },
      ],
    };
  const cases = fixtureSchema.parse(
    fixtures ?? JSON.parse(readProtected(root, 'policy/fixtures/shadow.json')),
  );
  const policy = loadPolicy(root),
    now = new Date('2026-01-10T04:00:00Z');
  const sha = 'a'.repeat(40),
    digest = 'sha256:' + 'b'.repeat(64),
    base = 'c'.repeat(40);
  const request = {
    projectId: 1,
    issueIid: 320,
    speakerId: 99,
    service: sop.service ?? 'orders',
    target_env: 'prod' as const,
    git_sha: sha,
    image_digest: digest,
    linked_issues: [],
  };
  const proof = {
    sha,
    digest,
    green: true as const,
    url: 'https://gitlab.example/fixture/-/jobs/1',
    finished_at: now.toISOString(),
    job_id: 1,
  };
  const results = cases.map((test) => {
    const ddl = test.scenario.startsWith('ddl');
    const facts: ReleaseFacts = {
      protected_sha: sha,
      build: proof,
      staging: proof,
      expected_prod_base_sha: base,
      changed_paths: ddl ? ['migrations/new.sql'] : ['src/view.ts'],
      gitlab_freeze: false,
    };
    let allowed = false;
    let reason = 'accepted';
    try {
      const manifest = createReleaseManifest(sop, policy, request, facts, now);
      const hash = manifestSha256(manifest);
      const eligible = [
        ...new Set(manifest.required_roles.flatMap((role) => policy.approvers.roles[role] ?? [])),
      ];
      const names =
        test.scenario === 'unapproved'
          ? []
          : test.scenario === 'ddl-single'
            ? eligible.slice(0, 1)
            : eligible;
      const approvals: Approval[] = names.map((username, i) => ({
        username,
        userId: i + 1,
        active: true,
        bot: false,
        manifest_sha256: hash,
      }));
      if (test.scenario === 'missing') facts.staging = null;
      if (test.scenario === 'expired') facts.staging = { ...proof, finished_at: '2025-01-01T00:00:00Z' };
      if (test.scenario === 'drift') facts.expected_prod_base_sha = 'd'.repeat(40);
      verifyRelease(sop, policy, manifest, hash, facts, approvals, now);
      allowed = true;
    } catch (e) {
      reason =
        e instanceof z.ZodError ? 'invalid_evidence' : e instanceof Error ? e.message : 'invalid_policy';
    }
    return { name: test.name, expected: test.allow, allowed, pass: allowed === test.allow, reason };
  });
  return { passed: results.every((r) => r.pass), results };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const input = process.env.DETENT_INPUT ? runInput.parse(JSON.parse(process.env.DETENT_INPUT)) : undefined;
  const target = z.enum(['dev', 'staging', 'prod']).default('prod').parse(process.env.TARGET_ENV);
  process.stdout.write(compileSop(process.argv[2] ?? '', { target, input }));
}
