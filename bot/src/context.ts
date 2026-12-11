import { gitlabFreezeActive } from '../../policy/freeze.js';
import { z } from 'zod';
import { requireSop } from '../../constitution/verify-sop-dag.js';
import { freezeActive, loadPolicy, type ReleaseFacts, type ReleaseRequest } from '../../policy/release.js';
import type { Binding } from './auth.js';
import { GitLab, issuePath, type Project } from './gitlab.js';
import { redact } from './issue-ux.js';

export type FactsReader = (request: ReleaseRequest) => Promise<ReleaseFacts>;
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
  include_linked_mrs: z.boolean().default(true),
  include_recent_releases: z.int().min(0).max(10).default(5),
});

export class ContextReader {
  constructor(
    private gl: GitLab,
    private root: string,
    private facts: FactsReader,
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
    const services = Object.keys(loadPolicy(this.root).environments.services);
    const service =
      services.find((s) => text.includes(s)) ?? (services.length === 1 ? services[0] : undefined);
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
    const project = await this.gl.project(actor.projectId);
    const head = project.default_branch ? await this.gl.api<{ protected: boolean; commit: { id: string } }>(
      `/projects/${project.id}/repository/branches/${encodeURIComponent(project.default_branch)}`,
    ) : { protected: false, commit: { id: '' } };
    const recent = await this.gl.api<
      {
        id: number;
        sha: string;
        status: string;
        environment: { name: string };
        deployable?: { web_url: string };
      }[]
    >(
      `/projects/${actor.projectId}/deployments?order_by=id&sort=desc&per_page=${Math.max(settings.include_recent_releases, 1)}`,
    );
    const current = service
      ? await this.gl.api<Array<{ sha: string }>>(
          `/projects/${actor.projectId}/deployments?environment=${encodeURIComponent(service + '/prod')}&status=success&order_by=id&sort=desc&per_page=1`,
        )
      : [];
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
      linked_items: linked,
      pre_env_evidence: [] as unknown[],
      service_context: {
        service,
        sop,
        sop_path: sopPath ?? null,
        protected_default_head: head.protected ? { ref: project.default_branch, sha: head.commit.id } : null,
        current_prod_sha: current[0]?.sha ?? null,
        freeze:
          (!!sop && freezeActive(sop, new Date())) ||
          gitlabFreezeActive(await this.gl.list('/projects/' + actor.projectId + '/freeze_periods')),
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
      for (const mr of linked.filter(
        (x) => x.kind === 'mr' && x.state === 'merged' && typeof x.git_sha === 'string',
      )) {
        // Evidence discovery uses the protected branch's jobs, never an MR author's note.
        try {
          const p = Number(mr.project_id);
          if (p === actor.projectId && head.protected) {
            const refs = new URLSearchParams([
              ['refs[]', String(mr.git_sha)],
              ['refs[]', head.commit.id],
            ]);
            const base = await this.gl.api<{ id: string }>(`/projects/${p}/repository/merge_base?${refs}`);
            mr.included_in_default_head = base.id === mr.git_sha;
          }
          const project = await this.gl.project(p);
          if (!project.default_branch) throw Error('missing default branch');
          const pipes = await this.gl.list<{ id: number }>(
            `/projects/${p}/pipelines?sha=${mr.git_sha}&ref=${encodeURIComponent(project.default_branch)}`,
          );
          let digest;
          for (const pipe of pipes) {
            const jobs = await this.gl.list<{ id: number; name: string; status: string }>(
              `/projects/${p}/pipelines/${pipe.id}/jobs?scope%5B%5D=success`,
            );
            const job = jobs.find((j) => j.name === 'build_and_attest' && j.status === 'success');
            if (!job) continue;
            const proof = await this.gl.api<{ git_sha: string; service: string; image_digest: string }>(
              `/projects/${p}/jobs/${job.id}/artifacts/detent/build.json`,
            );
            if (proof.git_sha === mr.git_sha && proof.service === service) {
              digest = proof.image_digest;
              break;
            }
          }
          if (!digest) throw Error('missing_build');
          const facts = await this.facts({
            projectId: p,
            issueIid: actor.issueIid,
            speakerId: actor.speakerId,
            service,
            target_env: 'prod',
            git_sha: String(mr.git_sha),
            image_digest: digest,
            linked_issues: [],
          });
          mr.image_digest = facts.build.digest;
          if (facts.staging) result.pre_env_evidence.push(facts.staging);
        } catch {
          mr.evidence_status = 'unknown';
        }
      }
    }
    return JSON.parse(
      JSON.stringify(result, (_key, value) => (typeof value === 'string' ? redact(value) : value)),
    );
  }
}
