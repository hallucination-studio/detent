import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { signPromotionReceipt } from './evidence.js';
import {
  allowedProjectIds,
  requireServiceBinding,
  resolveEffectiveSop,
  canonicalJson,
  createReleaseManifest,
  loadPolicy,
  manifestSha256,
  releaseRequest,
  stageForTarget,
  verifyRelease,
  type Approval,
  type Manifest,
  type ReleaseFacts,
} from './release.js';
import { evaluateShadowExperiments, type ShadowExperimentResult } from './shadow.js';
import { readReleaseFacts } from './gitlab-facts.js';
import { GitLabHttpError, ProtectedGitLab, required, trustedUrl } from './gitlab-client.js';
import { JumpServer } from './jumpserver.js';
import { externalKey, ReconcileLedger, runDeployment } from './reconcile.js';

const positive = z.number().int().positive();
const trigger = z.strictObject({
  projectId: positive,
  issueIid: positive,
  proposalNoteId: positive,
  manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
type Note = {
  id: number;
  system: boolean;
  body: string;
  author: { id: number };
  created_at: string;
  updated_at: string;
};
function manifestFromNote(note: Note, input: z.infer<typeof trigger>, botId: number) {
  if (
    note.id !== input.proposalNoteId ||
    note.author.id !== botId ||
    note.system ||
    !note.body.startsWith('### 发布确认\n')
  )
    throw Error('proposal_invalidated');
  const match = /<details><summary>冻结清单 JSON<\/summary>\s*<pre>([^<]*)<\/pre>\s*<\/details>/u.exec(
    note.body,
  );
  if (!match) throw Error('invalid_confirmation_card');
  const manifest = JSON.parse(
    match[1]!.replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&'),
  ) as Manifest;
  if (
    manifestSha256(manifest) !== input.manifest_sha256 ||
    manifest.projectId !== input.projectId ||
    manifest.issueIid !== input.issueIid
  )
    throw Error('manifest_sha256_mismatch');
  return manifest;
}
async function approvals(
  gl: ProtectedGitLab,
  project: string,
  notes: Note[],
  proposal: Note,
  m: Manifest,
  hash: string,
) {
  const resolved: Approval[] = [];
  const mrs = await gl.list<{ author: { id: number }; merge_user?: { id: number } | null }>(
    project + '/repository/commits/' + m.git_sha + '/merge_requests',
  );
  const build = await gl.api<{ user: { id: number } }>(project + '/jobs/' + m.build.job_id);
  const excluded = new Set([
    m.speakerId,
    build.user.id,
    ...mrs.flatMap((r) => [r.author.id, r.merge_user?.id]),
  ]);
  for (const note of notes) {
    if (
      note.system ||
      note.id <= proposal.id ||
      note.body.trim() !== 'approve ' + hash ||
      (m.target_tier === 'prod' && excluded.has(note.author.id))
    )
      continue;
    const [user, member] = await Promise.all([
      gl.api<{ id: number; username: string; state: string; bot: boolean }>('/users/' + note.author.id),
      gl.api<{ id: number; state: string; access_level: number }>(project + '/members/all/' + note.author.id),
    ]);
    if (
      user.id !== note.author.id ||
      member.id !== user.id ||
      user.bot !== false ||
      member.state !== 'active' ||
      member.access_level < 30
    )
      continue;
    resolved.push({
      userId: user.id,
      username: user.username,
      active: user.state === 'active',
      bot: user.bot,
      manifest_sha256: hash,
    });
  }
  return resolved;
}
const maintainerBranch = z.object({
  allow_force_push: z.literal(false),
  merge_access_levels: z.array(z.object({ access_level: z.int().min(40) })).nonempty(),
  push_access_levels: z.array(z.object({ access_level: z.union([z.literal(0), z.int().min(40)]) })).nonempty(),
});

async function verifyProductionProtection(gl: ProtectedGitLab, project: number, env: string) {
  const collection = '/projects/' + project + '/protected_environments';
  try {
    const protection = await gl.api<{ name: string }>(collection + '/' + encodeURIComponent(env));
    if (protection?.name !== env) throw Error('unprotected_environment');
    return;
  } catch (error) {
    if (!(error instanceof GitLabHttpError && error.status === 404)) throw error;
  }
  try {
    await gl.api(collection);
    throw Error('unprotected_environment');
  } catch (error) {
    if (!(error instanceof GitLabHttpError && error.status === 404)) throw error;
  }

  // GitLab may also conceal unavailable resources on EE with a 404.
  const metadata = await gl.api<{ enterprise: boolean }>('/metadata');
  if (metadata?.enterprise !== false) throw Error('unprotected_environment');
  const branch = await gl.api('/projects/' + project + '/protected_branches/' + encodeURIComponent(required('CI_DEFAULT_BRANCH')));
  if (!maintainerBranch.safeParse(branch).success) throw Error('unprotected_environment');
}

async function postCallback(
  type: 'verification_result' | 'rollback_alert',
  m: Manifest,
  status: string,
  evidence: string[],
) {
  const payload = JSON.stringify({
    type,
    projectId: m.projectId,
    issueIid: m.issueIid,
    executionId: externalKey(m),
    evidence_urls: evidence,
    status,
  });
  const signature = createHmac('sha256', required('DETENT_CALLBACK_SECRET')).update(payload).digest('hex');
  const res = await fetch(trustedUrl(required('DETENT_CALLBACK_URL')), {
    method: 'POST',
    body: payload,
    headers: { 'Content-Type': 'application/json', 'X-Detent-Signature': signature },
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
  });
  if (!res.ok) throw Error('callback_delivery_failed');
}
export async function runProtectedBlock(block: string, evidenceDir = 'detent-evidence') {
  if (
    required('CI_COMMIT_REF_PROTECTED') !== 'true' ||
    required('CI_COMMIT_REF_NAME') !== required('CI_DEFAULT_BRANCH') ||
    required('CI_PIPELINE_SOURCE') !== 'parent_pipeline'
  )
    throw Error('protected_child_pipeline_required');
  const input = trigger.parse(JSON.parse(required('DETENT_INPUT')));
  const gl = new ProtectedGitLab(required('CI_API_V4_URL'), required('DETENT_GITLAB_TOKEN'));
  if (!allowedProjectIds().includes(input.projectId)) throw Error('project_denied');
  const bot = z.coerce.number().int().positive().parse(required('DETENT_BOT_ID'));
  const project = '/projects/' + input.projectId,
    issue = project + '/issues/' + input.issueIid;
  const jobUrl = trustedUrl(required('CI_JOB_URL')).href;
  const policy = loadPolicy();
  const targetService = required('TARGET_SERVICE');
  const sourceProject = await gl.api<{ id: number; default_branch: string; path_with_namespace?: string }>(project);
  const binding = requireServiceBinding(policy, {
    projectId: input.projectId, pathWithNamespace: sourceProject.path_with_namespace,
  }, targetService);
  const { sop, path } = resolveEffectiveSop(process.cwd(), targetService, policy);
  if (required('DETENT_SOP_PATH') !== path) throw Error('target_denied');
  const issueData = await gl.api<{ web_url: string; labels: string[] }>(issue);
  const stage = sop.stages.find((s) => s.id === required('DETENT_STAGE') && s.uses === 'block/' + block);
  if (!stage) throw Error('uncertified_job');
  const me = await gl.api<{ id: number }>('/user');
  const jobId = z.coerce.number().int().positive().parse(required('CI_JOB_ID'));
  const ciProject = z.coerce.number().int().positive().parse(required('CI_PROJECT_ID'));
  const ciPipelineId = z.coerce.number().int().positive().parse(required('CI_PIPELINE_ID'));
  const attestationKey = required('DETENT_ATTESTATION_KEY');
  const factOptions = { policy, ciProjectId: ciProject, attestationKey };
  const ciJob = await gl.api<{
    name: string;
    ref: string;
    pipeline: { id: number; sha: string };
    user: { id: number };
  }>('/projects/' + ciProject + '/jobs/' + jobId);
  if (
    ciJob.name !== 'detent_' + stage.id ||
    ciJob.ref !== required('CI_DEFAULT_BRANCH') ||
    ciJob.pipeline.sha !== required('CI_COMMIT_SHA') ||
    ciJob.pipeline.id !== ciPipelineId
  )
    throw Error('untrusted_ci_context');
  async function report(status: string, message: string) {
    const marker = '<!-- detent-verification:' + externalId() + ':' + stage!.id + ':' + status + ' -->';
    const body =
      '### 发布验收 · ' +
      status +
      '\n\n' +
      message +
      '\n\n[受保护作业](' +
      jobUrl +
      ') · [来源工单](' +
      issueData.web_url +
      ')\n\n' +
      marker;
    const existing = (await gl.list<Note>(issue + '/notes')).find(
      (n) => n.author.id === me.id && n.body.endsWith(marker),
    );
    const note = await gl.api<{ id: number }>(
      issue + '/notes' + (existing ? '/' + existing.id : ''),
      existing ? 'PUT' : 'POST',
      { body },
    );
    return issueData.web_url + '#note_' + note.id;
  }
  function externalId() {
    return input.manifest_sha256.slice(0, 24);
  }
  const freeze = process.env.CI_DEPLOY_FREEZE === 'true';
  async function load() {
    const notes = await gl.list<Note>(issue + '/notes?order_by=created_at&sort=desc');
    const note = notes.find((n) => n.id === input.proposalNoteId);
    if (
      !note ||
      notes.some((n) => n.id > note.id && n.author.id === bot && n.body.startsWith('### 发布确认\n'))
    )
      throw Error('proposal_superseded');
    const m = manifestFromNote(note, input, bot);
    if (
      m.service !== sop.service ||
      m.target_env !== required('TARGET_ENV') ||
      m.service !== targetService ||
      binding.contract.targets[m.target_env]?.tier !== m.target_tier
    )
      throw Error('target_denied');
    const req = releaseRequest.parse(
      Object.fromEntries(Object.keys(releaseRequest.shape).map((k) => [k, m[k as keyof Manifest]])),
    );
    return { notes, note, m, req };
  }
  let settled = false;
  let status: 'PASS' | Awaited<ReturnType<typeof runDeployment>> = 'PASS';
  try {
    const { m, req } = await load();
    const isMutation = stage.id === stageForTarget(sop, m.target_env, policy).id;
    const attestation = canonicalJson({
      projectId: m.projectId,
      manifest_sha256: input.manifest_sha256,
      git_sha: m.git_sha,
      image_digest: m.image_digest,
      build_job: m.build.job_id,
    });
    const signature = createHmac('sha256', attestationKey)
      .update(attestation)
      .digest('hex');
    const attestationPath = resolve(evidenceDir, 'build-attestation.json');
    if (block !== 'build_and_attest') {
      const artifact = z
        .strictObject({ attestation: z.string(), signature: z.string().regex(/^[a-f0-9]{64}$/) })
        .parse(JSON.parse(readFileSync(attestationPath, 'utf8')));
      if (
        artifact.attestation !== attestation ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(artifact.signature))
      )
        throw Error('build_attestation_mismatch');
    }
    let verificationSnapshot: { facts: ReleaseFacts; time: Date } | undefined;
    async function recheck() {
      const check = await load();
      const records = await approvals(gl, project, check.notes, check.note, check.m, input.manifest_sha256);
      const facts = await readReleaseFacts(gl, check.req, freeze, factOptions);
      if (check.m.target_tier !== 'prod' && !records.some((a) => a.active))
        throw Error('issue_approval_required');
      const time = new Date();
      verifyRelease(sop, policy, check.m, input.manifest_sha256, facts, records, time);
      verificationSnapshot = { facts, time };
      if (m.target_tier === 'prod') {
        const env = m.service + '/' + m.target_env;
        await verifyProductionProtection(gl, ciProject, env);
        if (
          block === 'human_approval_gate' &&
          !records.some(
            (r) =>
              r.userId === ciJob.user.id &&
              m.required_roles.some((role) => policy.approvers.roles[role]?.includes(r.username)),
          )
        )
          throw Error('unauthorized_manual_job');
        if (sop.break_glass) {
          const issueNow = await gl.api<{ labels: string[] }>(issue);
          if (!issueNow.labels.includes('severity::P0')) throw Error('P0_issue_required');
          const actor = await gl.api<{ username: string; bot: boolean; state: string }>(
            '/users/' + m.speakerId,
          );
          if (
            actor.bot !== false ||
            actor.state !== 'active' ||
            !policy.approvers.roles['on-call']?.includes(actor.username)
          )
            throw Error('on_call_required');
        }
      }
    }
    if (block === 'human_approval_gate') await recheck();
    if (!isMutation && block !== 'human_approval_gate') {
      const facts = await readReleaseFacts(gl, req, freeze, factOptions);
      const time = new Date();
      const live = createReleaseManifest(sop, policy, req, facts, time);
      if (manifestSha256(live) !== input.manifest_sha256) throw Error('evidence_or_baseline_drift');
      verificationSnapshot = { facts, time };
    }
    const writeStage = () => {
      let shadow_experiments: ShadowExperimentResult[] = [];
      try {
        // A long canary can cross a freeze boundary. Compare at the same instant as the live check.
        if (verificationSnapshot) shadow_experiments = evaluateShadowExperiments(
          process.cwd(), m.service, m, policy, req, verificationSnapshot.facts, verificationSnapshot.time,
        );
      } catch {
        // Side-by-side diagnostics cannot delay settlement or invalidate a protected result.
      }
      writeFileSync(
        resolve(evidenceDir, stage.id + '.json'),
        JSON.stringify(
          {
            projectId: m.projectId,
            issueIid: m.issueIid,
            service: m.service,
            environment: m.target_env,
            git_sha: m.git_sha,
            image_digest: m.image_digest,
            manifest_sha256: input.manifest_sha256,
            status,
            job: jobUrl,
            source: issueData.web_url,
            ...(shadow_experiments.length && { shadow_experiments }),
          },
          null,
          2,
        ),
      );
    };
    if (isMutation) {
      const db = required('DETENT_RECONCILE_DB');
      if (!isAbsolute(db) || !existsSync(db)) throw Error('durable_reconciliation_store_required');
      const ledger = new ReconcileLedger(db);
      const transport = new JumpServer();
      try {
        status = await runDeployment(m, String(jobId), ledger, transport, {
          async verifyBaseline() {
            await recheck();
            if (sop.break_glass) {
              for (const previous of ledger.overdueHotfixes(m.lock_domain)) {
                const old = previous.manifest;
                const notes = await gl.list<Note>(
                  '/projects/' + old.projectId + '/issues/' + old.issueIid + '/notes',
                );
                // The retrospective must cite this execution's protected verification, not an unrelated lesson.
                const receipts = notes.filter(
                  (n) =>
                    n.author.id === me.id &&
                    n.body.includes('<!-- detent-verification:' + manifestSha256(old).slice(0, 24) + ':'),
                );
                const evidence = receipts.flatMap((r) => {
                  const job = /\((https?:[^)]+\/-\/jobs\/\d+)\)/.exec(r.body)?.[1];
                  return job ? ['#note_' + r.id, job] : ['#note_' + r.id];
                });
                if (
                  !notes.some(
                    (n) =>
                      n.author.id === bot &&
                      n.body.startsWith('### 验收复盘') &&
                      evidence.some((url) => n.body.includes(url)),
                  )
                )
                  throw Error('overdue_P0_retrospective');
              }
            }
            if (m.target_tier === 'prod' && (await transport.observe(m)).sha !== m.expected_prod_base_sha)
              throw Error('live_baseline_drift');
          },
          async rollbackAlert() {
            const url = await report('ROLLBACK_STARTED', '灰度指标触发回退，已提交机械回滚作业。');
            await postCallback('rollback_alert', m, 'rollback_started', [url, jobUrl]);
          },
        });
      } finally {
        ledger.close();
      }
      const observed = await transport.observe(m);
      if (
        (status === 'SUCCEEDED' &&
          (observed.sha !== m.git_sha || observed.image_digest !== m.image_digest || !observed.ready)) ||
        (status === 'ROLLED_BACK' && (observed.sha !== m.rollback_sha || !observed.ready))
      )
        throw Error('post_deploy_probe_mismatch');
      const ttl = binding.contract.targets[m.target_env].evidence_ttl ?? stage.with.evidence_ttl ?? '24h';
      const verified = new Date();
      const receipt = signPromotionReceipt({
        version: 1,
        source_project_id: m.projectId,
        service: m.service,
        target_env: m.target_env,
        tier: m.target_tier,
        git_sha: m.git_sha,
        artifact_digest: m.image_digest,
        build_job_id: m.build.job_id,
        ci_project_id: ciProject,
        pipeline_id: ciPipelineId,
        job_id: jobId,
        manifest_sha256: input.manifest_sha256,
        outcome: status,
        verified_at: verified.toISOString(),
        expires_at: new Date(verified.getTime() + parseInt(String(ttl), 10) * 3_600_000).toISOString(),
      }, attestationKey);
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(resolve(evidenceDir, 'receipt.json'), JSON.stringify(receipt));
      writeStage();
      settled = true;
      const environment = m.service + '/' + m.target_env;
      if (status === 'SUCCEEDED' || status === 'ROLLED_BACK') {
        const previous = await gl.api<{ sha: string }[]>(
          project +
            '/deployments?environment=' +
            encodeURIComponent(environment) +
            '&status=success&order_by=id&sort=desc&per_page=1',
        );
        if (previous[0]?.sha !== observed.sha) {
          await gl.api(project + '/deployments', 'POST', {
            environment,
            sha: observed.sha,
            ref: sourceProject.default_branch,
            tag: false,
            status: 'success',
          });
        }
      }
      const url = await report(
        status,
        '实测版本 ' +
          observed.sha +
          ' · 就绪 ' +
          observed.ready +
          ' · 重启 ' +
          observed.restarts +
          ' · P99 ' +
          observed.p99_ms +
          'ms · 目标 ' +
          m.service +
          '/' +
          m.target_env +
          ' · 提交 ' +
          m.git_sha +
          ' · 固定检查 ' +
          m.checks.join('、') +
          ' · 回退锚点 ' +
          m.rollback_sha,
      );
      try {
        await postCallback('verification_result', m, status, [url, jobUrl]);
      } catch (cause) {
        throw Error(status === 'SUCCEEDED' ? 'callback_delivery_failed' : status, { cause });
      }
    }
    if (!isMutation) {
      mkdirSync(evidenceDir, { recursive: true });
      if (block === 'build_and_attest')
        writeFileSync(attestationPath, JSON.stringify({ attestation, signature }));
      writeStage();
    }
    if (status === 'ROLLED_BACK' || status === 'FAILED') throw Error(status);
  } catch (error) {
    // Only explicitly public reasons leave the runner. Provider/validator diagnostics can contain private data.
    const raw = error instanceof Error ? error.message : '';
    const safe =
      /^[a-z_A-Z0-9 -]{1,80}$/.test(raw) || /^PENDING_RECONCILE: detent-[0-9]+-[0-9]+-[a-f0-9]+$/.test(raw)
        ? raw
        : 'protected_verification_failed';
    // Notification retries cannot change a verified physical outcome.
    if (settled && status === 'SUCCEEDED') throw Error(safe);
    await report('BLOCKED', safe);
    const fresh = await gl.api<{ labels: string[] }>(issue);
    await gl.api(issue, 'PUT', {
      add_labels: 'bot::blocked',
      remove_labels: fresh.labels.filter((l) => l.startsWith('bot::') && l !== 'bot::blocked').join(','),
    });
    throw Error(safe);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await runProtectedBlock(process.argv[2] ?? '');
