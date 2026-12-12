import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readCommitEvidence } from '../../policy/gitlab-facts.js';
import { gitlabFreezeActive } from '../../policy/freeze.js';
import { z } from 'zod';
import { readProtected, requireSop } from '../../constitution/verify-sop-dag.js';
import { freezeActive, loadPolicy, sha, type Evidence, type ReleaseFacts, type ReleaseRequest } from '../../policy/release.js';
import type { Binding } from './auth.js';
import { GitLab, issuePath, type Project } from './gitlab.js';
import { redact } from './issue-ux.js';

export type FactsReader = (request: Omit<ReleaseRequest, 'image_digest'> & { image_digest?: string }) => Promise<ReleaseFacts>;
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
  include_linked_mrs: z.boolean().default(true),
  include_recent_releases: z.int().min(0).max(10).default(5),
});

function rulePaths(root: string) {
  const paths: string[] = [];
  // Check each directory component before inspecting its children.
  const directories = ['constitution', 'policy', 'policy/blocks', 'sop/blueprints', 'sop/services'];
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

export class ContextReader {
  constructor(
    private gl: GitLab,
    private root: string,
  ) {}
  async read(actor: Binding, options: z.input<typeof contextInput>) {
    const settings = contextInput.parse(options);
    const [issue, notes] = await Promise.all([this.gl.issue(actor), this.gl.notes(actor)]);
    const timeline = notes.filter((n) => !n.system).slice(0, 20);
    const text = [
      issue.title,
      issue.description,
      ...timeline.filter((n) => n.author.id !== this.gl.botId).map((n) => n.body),
    ].join('\n');
    const policy = loadPolicy(this.root);
    const available_services = Object.keys(policy.environments.services).sort();
    let service: string | undefined;
    if (settings.service !== undefined) {
      if (!Object.hasOwn(policy.environments.services, settings.service)) throw Error('unknown_service');
      service = settings.service;
    } else if (available_services.length === 1) {
      service = available_services[0];
    }
    const available_rule_paths = rulePaths(this.root);
    for (const path of settings.rule_paths ?? []) {
      if (!available_rule_paths.includes(path)) throw Error('unknown_rule_path');
    }
    const selectedPaths = settings.include_rules ? available_rule_paths :
      settings.rule_paths?.length ? [...new Set(settings.rule_paths)] : undefined;
    const linked: Record<string, unknown>[] = [];
    const seen = new Set<string>();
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
              ? { failed_jobs: await this.gl.failedJobs(p, mr.head_pipeline.id!).catch(() => []) }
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
    const sopPath = service && `sop/services/${service}.sop.yml`;
    const sop = sopPath ? requireSop(sopPath, { root: this.root }) : undefined;
    const getBranch = async (projectId: number) => {
      const project = await this.gl.project(projectId);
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
      service ? this.gl.api<Array<{ sha: string }>>(
        prefix + '/deployments?environment=' + encodeURIComponent(service + '/prod') + '&status=success&order_by=id&sort=desc&per_page=1',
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
        timeline: timeline.map((n) => n.body),
      },
      ...(selectedPaths && {
        rules: Object.fromEntries(selectedPaths.map((path) => [path, readProtected(this.root, path)])),
      }),
      linked_items: linked,
      pre_env_evidence: [] as Evidence[],
      service_context: {
        service: service ?? null,
        available_services,
        available_rule_paths,
        ...(service ? {
          policy_context: {
            targets: policy.environments.services[service].targets,
            deny_assets: policy.environments.services[service].deny_assets,
            approvers: { environments: policy.approvers.environments, roles: policy.approvers.roles },
          },
        } : {}),
        sop,
        sop_path: sopPath ?? null,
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
    if (service) {
      const commits = new Map<string, typeof linked>();
      for (const mr of linked) {
        if (mr.kind !== 'mr' || mr.state !== 'merged' || typeof mr.git_sha !== 'string') continue;
        const key = mr.project_id + ':' + mr.git_sha;
        const group = commits.get(key);
        if (group) group.push(mr);
        else commits.set(key, [mr]);
      }
      const stagingJobs = await Promise.all([...commits.values()].map(async (mrs) => {
        const p = Number(mrs[0].project_id);
        const gitSha = String(mrs[0].git_sha);
        try {
          if (!branches.has(p)) branches.set(p, getBranch(p));
          const { project: targetProject, head: targetHead } = await branches.get(p)!;
          if (targetHead?.protected !== true) throw Error('unprotected_default_branch');
          const refs = new URLSearchParams([['refs[]', sha.parse(gitSha)], ['refs[]', sha.parse(targetHead.commit.id)]]);
          const base = await this.gl.api<{ id: string }>(`/projects/${p}/repository/merge_base?${refs}`);
          for (const mr of mrs) mr.included_in_default_head = base.id === gitSha;
          if (base.id !== gitSha) throw Error('commit_outside_default_branch');
          const { build, staging } = await readCommitEvidence(this.gl, p, targetProject.default_branch, service, gitSha, true);
          if (!build) throw Error('missing_build');
          for (const mr of mrs) {
            mr.image_digest = build.digest;
            mr.build_url = build.url;
            if (staging) mr.staging_url = staging.url;
          }
          return staging;
        } catch {
          for (const mr of mrs) mr.evidence_status = 'unknown';
        }
      }));
      const seenJobs = new Set<number>();
      for (const staging of stagingJobs) {
        if (staging && !seenJobs.has(staging.job_id)) {
          seenJobs.add(staging.job_id);
          result.pre_env_evidence.push(staging);
        }
      }
    }
    return JSON.parse(
      JSON.stringify(result, (_key, value) => (typeof value === 'string' ? redact(value) : value)),
    );
  }
}
