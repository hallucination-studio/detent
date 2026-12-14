import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { MAX_SKILL_BYTES, sensitiveSkillContent, SKILL_PATH_PATTERN } from '../../policy/skill-verify.js';
import { readCommitEvidence, readDependencyReceipts } from '../../policy/gitlab-facts.js';
import { gitlabFreezeActive } from '../../policy/freeze.js';
import { z } from 'zod';
import { readProtected } from '../../constitution/verify-sop-dag.js';
import {
  freezeActive, loadPolicy, prodTargetForService, resolveEffectiveSop, resolveServiceBinding,
  servicesForProject, sha, sortedDependencies, type Evidence, type Manifest, type ReleaseFacts, type ReleaseRequest,
} from '../../policy/release.js';
import type { Binding } from './auth.js';
import { GitLab, issuePath, sha256, type Note, type Project } from './gitlab.js';
import { capabilityGapId, capabilityGapSchema, redact } from './issue-ux.js';

export type FactsReader = (request: Omit<ReleaseRequest, 'image_digest'> & { image_digest?: string }) => Promise<ReleaseFacts>;
type ActiveCard = { hash: string; manifest: string; note: number; pipeline: number | null };
type ReleaseCandidate = {
  git_sha: string;
  image_digest: string;
  build_url: string;
  staging_url: string | null;
  accepted_pre_env_evidence: string[];
};
type MergeRequest = {
  iid: number;
  project_id: number;
  web_url: string;
  state: string;
  merge_commit_sha: string | null;
  squash_commit_sha: string | null;
  head_pipeline?: { id?: number; status: string };
};
export const contextInput = z.object({
  service: z.string().trim().min(1).max(63).optional()
    .describe('Optional service slug from available_services; auto-selected only when a single service is configured.'),
  include_rules: z.boolean().default(false),
  rule_paths: z.array(z.string().min(1).max(180)).max(32).optional()
    .describe('Optional subset of available_rule_paths to read; include_rules=true returns all allowlisted rules.'),
  skill_paths: z.array(z.string().min(1).max(180)).max(8).optional()
    .describe('Optional subset of available_skill_paths to read raw UTF-8 content and SHA-256 baseline.'),
  include_linked_mrs: z.boolean().default(true),
  include_recent_releases: z.int().min(0).max(10).default(5),
});

function rulePaths(root: string) {
  const paths: string[] = [];
  // Check each directory component before inspecting its children.
  const directories = ['constitution', 'policy', 'policy/blocks', 'sop/blueprints', 'sop/services', 'sop/experiments'];
  for (const dir of directories) {
    let parent = root;
    if (!dir.split('/').every((part) => {
      parent = join(parent, part);
      return lstatSync(parent, { throwIfNoEntry: false })?.isDirectory();
    })) continue;
    for (const file of readdirSync(parent, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      const path = dir + '/' + file.name;
      if (['constitution/articles.yml', 'policy/environments.yml', 'policy/approvers.yml',
        'policy/blocks/catalog.yml'].includes(path) ||
        (dir.startsWith('sop/') && /^[a-z0-9][a-z0-9_-]*\.sop\.yml$/.test(file.name)))
        paths.push(path);
    }
  }
  return paths.sort();
}

function skillPaths(root: string) {
  const base = realpathSync(root);
  const paths: string[] = [];
  function visit(path: string) {
    const full = join(base, path);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !realpathSync(full).startsWith(base + sep)) return;
    if (stat.isDirectory()) {
      for (const name of readdirSync(full)) visit(path + '/' + name);
    } else if (stat.isFile() && SKILL_PATH_PATTERN.test(path)) paths.push(path);
  }
  visit('skills');
  return paths.sort();
}

// A missing component denotes a new file. An unsafe component never does.
export function readSkillSource(root: string, path: string) {
  if (!SKILL_PATH_PATTERN.test(path)) throw Error('unknown_skill_path');
  const base = realpathSync(root);
  let full = base;
  const parts = path.split('/');
  for (const [i, part] of parts.entries()) {
    full = join(full, part);
    const entry = lstatSync(full, { throwIfNoEntry: false });
    if (!entry) return null;
    if (!(i === parts.length - 1 ? entry.isFile() : entry.isDirectory()) ||
        !realpathSync(full).startsWith(base + sep)) throw Error('unknown_skill_path');
    if (entry.isFile() && entry.size > MAX_SKILL_BYTES) throw Error('skill_file_too_large');
  }
  const bytes = readFileSync(full);
  if (bytes.length > MAX_SKILL_BYTES) throw Error('skill_file_too_large');
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (sensitiveSkillContent(raw)) throw Error('sensitive_skill_content');
  return { path, content_sha256: sha256(raw), content_utf8: raw };
}

function openCapabilityGaps(actor: Binding, botId: number, url: string, notes: Note[]) {
  const seen = new Set<string>();
  return notes.flatMap((note) => {
    if (note.system || note.author.id !== botId || !note.body.startsWith('### 平台能力缺口 · ')) return [];
    const gap_id = /\n<!-- detent-capability-gap:v1:([a-f0-9]{24}) -->\s*$/.exec(note.body)?.[1];
    if (!gap_id || seen.has(gap_id)) return [];
    const json = /<details><summary>能力缺口 JSON<\/summary>\s*<pre>([\s\S]*?)<\/pre>\s*<\/details>/.exec(note.body)?.[1];
    if (!json) return [];
    try {
      const gap = capabilityGapSchema.parse(JSON.parse(json.replaceAll('&lt;', '<').replaceAll('&gt;', '>')
        .replaceAll('&#47;', '/').replaceAll('&amp;', '&')));
      if (capabilityGapId(actor.projectId, actor.issueIid, gap) !== gap_id) return [];
      seen.add(gap_id);
      return [{ gap_id, note_id: note.id, url: url + '#note_' + note.id, ...gap }];
    } catch {
      return [];
    }
  }).reverse();
}

function summarizeNoteBody(raw: string, isBotNote: boolean) {
  const body = raw.replace(/\r?\n\r?\n<!-- detent[:\w-]+ -->\s*$/, '');
  if (!isBotNote && !raw.includes('<!-- detent-')) return body;
  return body
    .replace(/<details><summary>能力缺口 JSON<\/summary>[\s\S]*?<\/details>/g, '[能力缺口 JSON 已折叠]')
    .replace(/<details><summary>Shadow SOP 旁路对账<\/summary>[\s\S]*?<\/details>/g, '[Shadow SOP 旁路对账已折叠]')
    .replace(/<details><summary>知识契约 Diff<\/summary>[\s\S]*?<\/details>/g, '[知识契约 Diff 已折叠]')
    .replace(/<details><summary>冻结清单 JSON<\/summary>[\s\S]*?<\/details>/g, '[冻结清单 JSON 已折叠]')
    .replace(/<details><summary>Policy parameters<\/summary>[\s\S]*?<\/details>/g, '[SOP 参数 JSON 已折叠]')
    .replace(/```mermaid[\s\S]*?```/g, '[Mermaid 流程图已折叠]');
}

function proposalSnapshot(active: ActiveCard | undefined, url: string) {
  if (!active) return null;
  const m = JSON.parse(active.manifest) as Manifest;
  return {
    manifest_sha256: active.hash,
    proposal_note_id: active.note,
    proposal_url: active.note ? `${url}#note_${active.note}` : null,
    pipeline_id: active.pipeline && active.pipeline > 0 ? active.pipeline : null,
    service: m.service,
    target_env: m.target_env,
    target_tier: m.target_tier,
    target_baseline_sha: m.target_baseline_sha,
    rollback_sha: m.rollback_sha,
    git_sha: m.git_sha,
    image_digest: m.image_digest,
    expected_prod_base_sha: m.expected_prod_base_sha,
    evidence_expires_at: m.evidence_expires_at,
    risk_tier: m.risk_tier,
    escalation_flags: m.escalation_flags,
    required_roles: m.required_roles,
    min_approvals: m.min_approvals,
    rollout: m.rollout,
  };
}

export class ContextReader {
  constructor(
    private gl: GitLab,
    private root: string,
    private activeCard?: (key: Pick<Binding, 'projectId' | 'issueIid'>) => ActiveCard | undefined,
    private ciProjectId?: number,
  ) {}
  async read(actor: Binding, options: z.input<typeof contextInput>) {
    const settings = contextInput.parse(options);
    const [issue, notes, sourceProject] = await Promise.all([
      this.gl.issue(actor), this.gl.notes(actor), this.gl.project(actor.projectId),
    ]);
    const progressTag = '<!-- detent:' + sha256('turn:' + actor.triggerEventId) + ' -->';
    const timeline = notes.filter((n) => !n.system && !(
      n.author.id === this.gl.botId && n.body.endsWith(progressTag) && n.body.startsWith('已受理，正在处理本次工单。')
    )).slice(0, 20);
    const text = [
      issue.title,
      issue.description,
      ...timeline.filter((n) => n.author.id !== this.gl.botId).map((n) => n.body),
    ].join('\n');
    const policy = loadPolicy(this.root);
    const projectRef = { projectId: actor.projectId, pathWithNamespace: sourceProject.path_with_namespace };
    const available_services = servicesForProject(policy, projectRef);
    const binding = resolveServiceBinding(policy, projectRef, settings.service);
    const service = binding?.service;
    const prodEnv = binding && prodTargetForService(binding.contract);
    const dependencies = sortedDependencies(Object.values(binding?.contract.targets ?? {})
      .flatMap((target) => target.dependencies ?? []));
    const dependency_receipts = await Promise.all(dependencies.map(async (dep) => {
      try {
        const [receipt] = await readDependencyReceipts(this.gl, policy, this.ciProjectId, [dep]);
        return { ...dep, status: 'verified', receipt };
      } catch (error) {
        return { ...dep, status: error instanceof Error && error.message === 'dependency_drifted' ? 'drifted' : 'unmet' };
      }
    }));
    const available_rule_paths = rulePaths(this.root);
    const available_skill_paths = skillPaths(this.root);
    const skill_sources = [...new Set(settings.skill_paths)].map((path) => {
      if (!available_skill_paths.includes(path)) throw Error('unknown_skill_path');
      const source = readSkillSource(this.root, path);
      if (!source) throw Error('unknown_skill_path');
      return source;
    });
    for (const path of settings.rule_paths ?? []) {
      if (!available_rule_paths.includes(path)) throw Error('unknown_rule_path');
    }
    const selectedPaths = settings.include_rules ? available_rule_paths :
      settings.rule_paths?.length ? [...new Set(settings.rule_paths)] : undefined;
    const linked: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    const pipelineTraces = new Map<string, ReturnType<GitLab['failedJobs']>>();
    const failedJobs = (project: number, pipeline: number) => {
      const key = project + ':' + pipeline;
      if (!pipelineTraces.has(key))
        pipelineTraces.set(key, this.gl.failedJobs(project, pipeline).catch(() => []));
      return pipelineTraces.get(key)!;
    };
    const visit = async (p: number, kind: string, iid: number) => {
      const key = p + kind + iid;
      if (
        seen.has(key) ||
        seen.size >= 40 ||
        (p === actor.projectId && kind === '#' && iid === actor.issueIid)
      )
        return;
      seen.add(key);
      if (p !== actor.projectId && !(await this.gl.permits(actor.speakerId, p))) {
        linked.push({ status: 'access_denied' });
        return;
      }
      const actorKey = { projectId: p, issueIid: iid };
      try {
        if (kind === '#') {
          const source = await this.gl.issue(actorKey);
          linked.push({ kind: 'issue', url: source.web_url, title: source.title });
          const mrs = await this.gl.list<MergeRequest>(issuePath(actorKey) + '/related_merge_requests');
          for (const mr of mrs) await visit(mr.project_id, '!', mr.iid);
        } else {
          const mr = await this.gl.api<MergeRequest>(`/projects/${p}/merge_requests/${iid}`);
          linked.push({
            kind: 'mr',
            project_id: p,
            url: mr.web_url,
            state: mr.state,
            git_sha: mr.merge_commit_sha ?? mr.squash_commit_sha,
            pipeline_status: mr.head_pipeline?.status ?? 'unknown',
            ...(mr.head_pipeline && ['failed', 'canceled', 'manual'].includes(mr.head_pipeline.status) &&
              Number.isSafeInteger(mr.head_pipeline.id)
              ? { failed_jobs: await failedJobs(p, mr.head_pipeline.id!) }
              : {}),
          });
        }
      } catch {
        linked.push({ kind, iid, status: 'not_found' });
      }
    };
    if (settings.include_linked_mrs) {
      for (const match of text.matchAll(/https?:\/\/[^\s)<>]+\/-\/(issues|merge_requests)\/(\d+)/g)) {
        const url = new URL(match[0]);
        if (url.origin !== this.gl.base.origin) continue;
        try {
          const path = url.pathname
            .split('/-/')[0]!
            .slice(this.gl.base.pathname.replace(/\/$/, '').length + 1);
          const target = await this.gl.api<Project>('/projects/' + encodeURIComponent(path));
          await visit(target.id, match[1] === 'issues' ? '#' : '!', Number(match[2]));
        } catch {
          linked.push({ status: 'access_denied' });
        }
      }
      for (const match of text.matchAll(/(?:^|[\s(])([#!])(\d+)\b/g))
        await visit(actor.projectId, match[1], Number(match[2]));
      for (const mr of await this.gl.list<MergeRequest>(issuePath(actor) + '/related_merge_requests'))
        await visit(mr.project_id, '!', mr.iid);
    }
    const effective = service ? resolveEffectiveSop(this.root, service, policy) : undefined;
    const sop = effective?.sop;
    const getBranch = async (projectId: number) => {
      const project = projectId === actor.projectId ? sourceProject : await this.gl.project(projectId);
      const head = project.default_branch ? await this.gl.api<{ protected: boolean; commit: { id: string } }>(
        `/projects/${projectId}/repository/branches/${encodeURIComponent(project.default_branch)}`,
      ) : null;
      return { project, head };
    };
    const branches = new Map([[actor.projectId, getBranch(actor.projectId)]]);
    const prefix = '/projects/' + actor.projectId;
    const [{ project, head }, recent, periods, current] = await Promise.all([
      branches.get(actor.projectId)!,
      this.gl.api<{
        id: number; sha: string; status: string; environment: { name: string }; deployable?: { web_url: string };
      }[]>(prefix + '/deployments?order_by=id&sort=desc&per_page=' + Math.max(settings.include_recent_releases, 1)),
      this.gl.list(prefix + '/freeze_periods'),
      prodEnv ? this.gl.api<Array<{ sha: string }>>(
        prefix + '/deployments?environment=' + encodeURIComponent(service + '/' + prodEnv) + '&status=success&order_by=id&sort=desc&per_page=1',
      ) : [],
    ]);
    const result = {
      issue: {
        title: issue.title,
        description: issue.description,
        labels: issue.labels,
        author: issue.author.id,
        speaker: actor.speakerUsername,
        url: issue.web_url,
        timeline: timeline.toReversed().map((n) => ({
          id: n.id,
          ...(n.created_at && { created_at: n.created_at }),
          author_role: n.author.id === this.gl.botId ? 'bot' as const : 'human' as const,
          author_id: n.author.id,
          ...(n.author.username && { author_username: n.author.username }),
          url: `${issue.web_url}#note_${n.id}`,
          body: summarizeNoteBody(n.body, n.author.id === this.gl.botId),
        })),
      },
      active_proposal: proposalSnapshot(this.activeCard?.(actor), issue.web_url),
      open_capability_gaps: openCapabilityGaps(actor, this.gl.botId, issue.web_url, notes),
      ...(selectedPaths && {
        rules: Object.fromEntries(selectedPaths.map((path) => [path, readProtected(this.root, path)])),
      }),
      ...(skill_sources.length && { skill_sources }),
      linked_items: linked,
      release_candidate: null as ReleaseCandidate | null,
      pre_env_evidence: [] as Evidence[],
      service_context: {
        ...(dependencies.length && { dependency_receipts }),
        service: service ?? null,
        available_services,
        available_rule_paths,
        available_skill_paths,
        ...(binding ? {
          policy_context: {
            ...binding.contract,
            approvers: {
              environments: policy.approvers.environments,
              roles: policy.approvers.roles,
              ...(policy.approvers.tiers ? { tiers: policy.approvers.tiers } : {}),
            },
          },
        } : {}),
        sop,
        sop_path: effective?.path ?? null,
        protected_default_head: head?.protected === true ? { ref: project.default_branch, sha: head.commit.id } : null,
        current_prod_sha: current[0]?.sha ?? null,
        freeze:
          (!!sop && freezeActive(sop, new Date())) ||
          gitlabFreezeActive(periods),
      },
      recent_releases: recent.slice(0, settings.include_recent_releases).map((d) => ({
        id: d.id,
        sha: d.sha,
        status: d.status,
        environment: d.environment.name,
        url: d.deployable?.web_url,
      })),
    };
    if (service && binding) {
      const { targets } = binding.contract;
      const required = new Set<string>();
      for (const [env, config] of Object.entries(targets)) {
        if (config.tier === 'pre_prod') required.add(env);
        if (config.tier === 'prod') {
          for (const req of config.requires) required.add(req);
        }
      }
      const requiredPreEnvs = [...required].sort().map((env) => ({ env, tier: targets[env].tier }));
      const commits = new Map<string, typeof linked>();
      for (const mr of linked) {
        if (mr.kind !== 'mr' || mr.state !== 'merged' || typeof mr.git_sha !== 'string') continue;
        const key = mr.project_id + ':' + mr.git_sha;
        const group = commits.get(key);
        if (group) group.push(mr);
        else commits.set(key, [mr]);
      }
      await Promise.all([...commits.values()].map(async (mrs) => {
        const p = Number(mrs[0].project_id);
        const gitSha = String(mrs[0].git_sha);
        try {
          if (!branches.has(p)) branches.set(p, getBranch(p));
          const { project: targetProject, head: targetHead } = await branches.get(p)!;
          if (targetHead?.protected !== true) throw Error('unprotected_default_branch');
          const refs = new URLSearchParams([['refs[]', sha.parse(gitSha)], ['refs[]', sha.parse(targetHead.commit.id)]]);
          const base = await this.gl.api<{ id: string }>(`/projects/${p}/repository/merge_base?${refs}`);
          const matchesHead = gitSha === targetHead.commit.id;
          for (const mr of mrs) {
            mr.included_in_default_head = base.id === gitSha;
            mr.matches_default_head = matchesHead;
          }
          if (base.id !== gitSha) throw Error('commit_outside_default_branch');
          const source = p === actor.projectId ? binding : resolveServiceBinding(policy, {
            projectId: p, pathWithNamespace: targetProject.path_with_namespace,
          }, service);
          if (!source) throw Error('service_project_denied');
          const { build, staging, pre_env_evidence } = await readCommitEvidence(
            this.gl, p, targetProject.default_branch, service, gitSha, true,
            { build: source.build, ciProjectId: this.ciProjectId, requiredPreEnvs },
          );
          if (!build) throw Error('missing_build');
          for (const mr of mrs) {
            mr.image_digest = build.digest;
            mr.build_url = build.url;
            if (staging) mr.staging_url = staging.url;
          }
          // Only one (project, SHA) group can match this Issue's protected default head.
          if (p === actor.projectId && matchesHead) {
            const proofs = Object.values(pre_env_evidence);
            result.release_candidate = {
              git_sha: gitSha,
              image_digest: build.digest,
              build_url: build.url,
              staging_url: staging?.url ?? null,
              accepted_pre_env_evidence: [build.url, ...proofs.map((proof) => proof.url)],
            };
            result.pre_env_evidence.push(...proofs);
          }
        } catch {
          for (const mr of mrs) mr.evidence_status = 'unknown';
        }
      }));
    }
    return JSON.parse(
      JSON.stringify(result, (_key, value) => (typeof value === 'string' ? redact(value) : value)),
    );
  }
}
