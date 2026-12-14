import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { SKILL_PATH_PATTERN } from '../../policy/skill-verify.js';
import type { Binding } from './auth.js';
import { labelChange, plain, redact, type Label } from './issue-ux.js';

export interface Project {
  id: number;
  web_url: string;
  default_branch: string;
  path_with_namespace: string;
}
interface Issue {
  state: string;
  iid: number;
  title: string;
  description: string | null;
  web_url: string;
  labels: string[];
  confidential: boolean;
  author: { id: number };
  assignees: { id: number }[];
}
export interface Note {
  id: number;
  body: string;
  system: boolean;
  created_at?: string;
  updated_at?: string;
  author: { id: number; username?: string };
}
interface User {
  id: number;
  username: string;
  state: string;
  bot: boolean;
}
interface PipelineJob {
  id: number;
  name: string;
  status: string;
  stage: string;
  failure_reason?: string | null;
  web_url: string;
}

function traceTail(trace: string) {
  const clean = stripVTControlCharacters(trace);
  const tail = redact(clean.slice(-4000)).slice(-4000);
  if (clean.length <= 4000) return tail;
  const safe = redact(clean);
  if (safe.endsWith(tail)) return tail;

  // The cut interrupted a secret. Keep the diagnostic suffix that also survived full redaction.
  let shared = 0;
  while (shared < tail.length && tail.at(-1 - shared) === safe.at(-1 - shared)) shared++;
  return ('[redacted]' + tail.slice(tail.length - shared)).slice(-4000);
}
type Key = Pick<Binding, 'projectId' | 'issueIid'>;
type Auth = 'default' | 'mr' | 'pipeline';
export function issuePath(k: Key) {
  return `/projects/${k.projectId}/issues/${k.issueIid}`;
}
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
class ApiError extends Error {
  constructor(readonly status: number, detail?: string) {
    super(detail ? `GitLab HTTP ${status}: ${detail}` : `GitLab HTTP ${status}`);
  }
}

export class GitLab {
  private readonly candidateGates = new Map<string, ReturnType<GitLab['launchPipeline']>>();

  constructor(
    readonly base: URL,
    private token: string,
    readonly botId: number,
    private mrToken = token,
    private transport: typeof fetch = fetch,
    private readToken = token,
    private pipelineToken?: string,
  ) {}
  private async fetch(path: string, method = 'GET', data?: unknown, auth: Auth = 'default') {
    const url = new URL(this.base.href.replace(/\/$/, '') + '/api/v4' + path);
    if (url.origin !== this.base.origin || !path.startsWith('/')) throw new Error('invalid GitLab resource');
    const response = await this.transport(url, {
      method,
      headers: {
        'PRIVATE-TOKEN': auth === 'pipeline' ? this.pipelineToken! : auth === 'mr' ? this.mrToken :
          method === 'GET' ? this.readToken : this.token,
        'Content-Type': 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      let detail = raw;
      try {
        const body = JSON.parse(raw);
        const message = body?.message ?? body?.error;
        if (typeof message === 'string') detail = message;
        else if (message && typeof message === 'object') detail = JSON.stringify(message);
      } catch {
        /* GitLab and proxies can return plain text. */
      }
      detail = Array.from(redact(detail).replace(/\s+/g, ' ').trim()).slice(0, 200).join('');
      throw new ApiError(response.status, detail || undefined);
    }
    return response;
  }
  async api<T>(path: string, method = 'GET', data?: unknown, auth: Auth = 'default'): Promise<T> {
    const response = await this.fetch(path, method, data, auth);
    return response.status === 204 ? (undefined as T) : response.json();
  }
  async text(path: string): Promise<string> {
    const reader = (await this.fetch(path)).body?.getReader();
    if (!reader) return '';
    const tailBytes = 32 * 1024;
    // One retained window plus space to ingest the next window without reallocating per chunk.
    const buffer = Buffer.allocUnsafe(2 * tailBytes);
    let used = 0;
    let total = 0;
    function retainTail() {
      if (used <= tailBytes) return true;
      let start = used - tailBytes;
      while (start < used && (buffer[start] & 0xc0) === 0x80) start++;
      const complete = stripVTControlCharacters(buffer.toString('utf8', 0, used));
      const retained = stripVTControlCharacters(buffer.toString('utf8', start, used));
      // A token or private key can start in discarded bytes and continue into the window.
      if (!redact(complete).endsWith(redact(retained).slice(-4000))) return false;
      buffer.copyWithin(0, start, used);
      used -= start;
      return true;
    }
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > 4 * 1024 * 1024) {
          await reader.cancel();
          return '[trace truncated]';
        }
        for (let offset = 0; offset < value.length;) {
          if (used === buffer.length && !retainTail()) {
            await reader.cancel();
            return '[trace truncated]';
          }
          const size = Math.min(buffer.length - used, value.length - offset);
          buffer.set(value.subarray(offset, offset + size), used);
          used += size;
          offset += size;
        }
      }
      // At EOF the remaining context is complete, including any secret crossing the final cut.
      return retainTail() ? buffer.toString('utf8', 0, used) : traceTail(buffer.toString('utf8', 0, used));
    } finally {
      reader.releaseLock();
    }
  }
  async failedJobs(projectId: number, pipelineId: number) {
    const root = '/projects/' + projectId;
    const statuses = ['failed', 'canceled', 'manual'];
    const query = new URLSearchParams(statuses.map((status) => ['scope[]', status]));
    query.set('per_page', '5');
    const jobs = await this.api<PipelineJob[]>(root + '/pipelines/' + pipelineId + '/jobs?' + query);
    const selected = jobs.filter((job) => statuses.includes(job.status)).slice(0, 5);
    return Promise.all(selected.map(async (job) => {
      const trace = job.status === 'manual'
        ? ''
        : await this.text(root + '/jobs/' + job.id + '/trace').catch(() => '');
      return {
        id: job.id,
        name: redact(job.name),
        status: job.status,
        stage: redact(job.stage),
        failure_reason: job.failure_reason ? redact(job.failure_reason) : null,
        web_url: redact(job.web_url),
        log_tail: traceTail(trace),
      };
    }));
  }
  async inspectPipelineJobs(projectId: number, pipelineId: number) {
    try {
      const jobs = await this.failedJobs(projectId, pipelineId);
      return {
        jobs_query_status: 'ok' as const,
        failed_jobs: jobs,
        manual_jobs: jobs
          .filter((job) => job.status === 'manual')
          .map(({ id, name, status, stage, web_url }) => ({ id, name, status, stage, web_url })),
      };
    } catch {
      return { jobs_query_status: 'query_failed' as const, failed_jobs: [], manual_jobs: [] };
    }
  }
  async list<T>(path: string): Promise<T[]> {
    const result: T[] = [];
    for (let page = 1; page <= 50; page++) {
      const response = await this.fetch(
        path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page,
      );
      const rows = (await response.json()) as T[];
      result.push(...rows);
      if (rows.length < 100 || response.headers.get('x-next-page') === '') return result;
    }
    throw new Error('GitLab collection too large');
  }
  project(id: number) {
    return this.api<Project>('/projects/' + id);
  }
  issue(k: Key) {
    return this.api<Issue>(issuePath(k));
  }
  user(id: number) {
    return this.api<User>('/users/' + id);
  }
  async permits(speaker: number, project: number, write = false): Promise<boolean> {
    try {
      const [user, member] = await Promise.all([
        this.user(speaker),
        this.api<{ access_level: number; state: string }>(`/projects/${project}/members/all/${speaker}`),
      ]);
      return (
        user.id === speaker &&
        user.state === 'active' &&
        user.bot === false &&
        member.state === 'active' &&
        member.access_level >= (write ? 30 : 20)
      );
    } catch {
      return false;
    }
  }
  async actorPermitted(actor: Binding, write = false) {
    if (actor.speakerId === 0)
      return !write && ['pipeline_event', 'verification_result', 'rollback_alert', 'rules_published'].includes(actor.eventKind);
    return this.permits(actor.speakerId, actor.projectId, write);
  }
  async launchPipeline(repo: number, ref: string, inputs: Record<string, string | number>) {
    if (!this.pipelineToken) throw Error('pipeline launch token unavailable');
    return this.api<{ id: number; web_url: string }>(
      '/projects/' + repo + '/pipeline', 'POST', { ref, inputs }, 'pipeline',
    );
  }
  async ensureCandidateGate(
    repo: number,
    ref: string,
    inputs: { purpose: 'sop' | 'skills'; mr_iid: number; head_sha: string },
    options?: { force?: boolean },
  ) {
    const key = `${repo}:${ref}:${inputs.purpose}:${inputs.mr_iid}:${inputs.head_sha}`;
    const existing = this.candidateGates.get(key);
    if (existing && !options?.force) return existing;
    // The MR open webhook can race the API response to the creating tool.
    const launch = this.launchPipeline(repo, ref, inputs).then(({ id, web_url }) => ({ id, web_url }));
    this.candidateGates.set(key, launch);
    try {
      return await launch;
    } catch (error) {
      if (this.candidateGates.get(key) === launch) this.candidateGates.delete(key);
      throw error;
    }
  }
  notes(key: Key) {
    return this.list<Note>(issuePath(key) + '/notes?order_by=created_at&sort=desc');
  }
  async putNote(key: Key, marker: string, body: string, options?: { rawTag?: string }) {
    const tag = options?.rawTag ?? `<!-- detent:${sha256(marker)} -->`;
    const existing = (await this.notes(key)).find((n) => n.author.id === this.botId && n.body.endsWith(tag));
    const text = redact(body).replace(/^\s*\/(?=[a-z])/gim, '&#47;') + '\n\n' + tag;
    if (existing?.body === text) return existing.id;
    const path = issuePath(key) + '/notes';
    const note = await this.api<Note>(existing ? path + '/' + existing.id : path, existing ? 'PUT' : 'POST', {
      body: text,
    });
    return note.id;
  }
  async state(key: Key, label: Label, options?: { preserveSettled?: boolean; preserveDoneOnly?: boolean }) {
    const issue = await this.issue(key);
    if (options?.preserveDoneOnly && issue.labels.includes('bot::done')) return;
    if (options?.preserveSettled && (issue.labels.includes('bot::blocked') || issue.labels.includes('bot::done')))
      return;
    await this.api(issuePath(key), 'PUT', labelChange(label, issue.labels));
  }
  async eyes(key: Key, noteId?: number) {
    const path = issuePath(key) + (noteId ? '/notes/' + noteId : '') + '/award_emoji';
    try {
      await this.api(path, 'POST', { name: 'eyes' });
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409)) throw e;
    }
  }
  async candidate(
    repo: number,
    source: string,
    path: string,
    content: string,
    title: string,
    track: 'sop' | 'skills',
  ) {
    const rule =
      track === 'sop' ? /^sop\/(?:[\w-]+\/)*[\w-]+\.sop\.yml$/ : SKILL_PATH_PATTERN;
    if (!rule.test(path) || content !== redact(content)) throw new Error('invalid proposal path or secret');
    const rationale = plain(title).trim();
    const sourceLine = '来源工单 ' + source;
    const pathLine = sourceLine + ' · ' + path;
    const subject = Array.from(rationale.split(/\r?\n/, 1)[0] || path).slice(0, 255).join('');
    const project = await this.project(repo);
    const branch = 'detent/' + track + '-' + sha256(JSON.stringify([source, path, content])).slice(0, 32);
    const root = `/projects/${repo}`;
    type CandidateMr = { iid: number; web_url: string; state: string; sha: string };
    const lookup = async () => {
      const matches = await this.list<CandidateMr>(
        root + '/merge_requests?' + new URLSearchParams({
          scope: 'all',
          source_branch: branch,
          target_branch: project.default_branch,
        }),
      );
      return matches.find((candidate) => candidate.state === 'opened') ?? matches[0];
    };
    // GitLab may already have removed the source branch of a historical MR.
    const existing = await lookup();
    if (existing && ['merged', 'closed'].includes(existing.state)) {
      return { url: existing.web_url, iid: existing.iid, sha: existing.sha, state: existing.state, existed: true };
    }
    const file = root + '/repository/files/' + encodeURIComponent(path);
    const at = (ref: string) => file + '?ref=' + encodeURIComponent(ref);
    const matches = async () => {
      try {
        const result = await this.api<{ content_sha256: string }>(at(branch));
        if (result.content_sha256 !== sha256(content)) throw new Error('candidate branch drifted');
        return true;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return false;
        throw e;
      }
    };
    if (!(await matches())) {
      let action = 'update';
      try {
        await this.api(at(project.default_branch));
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e;
        action = 'create';
      }
      try {
        await this.api(
          root + '/repository/commits',
          'POST',
          {
            branch,
            start_branch: project.default_branch,
            commit_message: subject + '\n\n' + source,
            actions: [{ action, file_path: path, content }],
          },
          'mr',
        );
      } catch (e) {
        if (!(await matches())) throw e;
      }
    }
    // Reusing a deterministic branch must never attach unrelated changes to a proposal.
    const head = await this.api<{ commit: { id: string; parent_ids: string[] } }>(
      root + '/repository/branches/' + encodeURIComponent(branch),
    );
    const { id: revision, parent_ids: parents } = head.commit;
    if (!/^[a-f0-9]{40}$/.test(revision) || parents.length !== 1 || !/^[a-f0-9]{40}$/.test(parents[0]))
      throw Error('invalid candidate ancestry');
    const base = await this.api<{ id: string }>(
      root +
        '/repository/merge_base?' +
        new URLSearchParams([
          ['refs[]', parents[0]],
          ['refs[]', project.default_branch],
        ]),
    );
    if (base.id !== parents[0]) throw Error('candidate base outside protected branch');
    const comparison = await this.api<{
      compare_timeout?: boolean;
      overflow?: boolean;
      diffs: { old_path: string; new_path: string; new_file: boolean; deleted_file: boolean; b_mode?: string }[];
    }>(root + '/repository/compare?from=' + parents[0] + '&to=' + revision + '&straight=true');
    if (comparison.compare_timeout || comparison.overflow || !Array.isArray(comparison.diffs) ||
        comparison.diffs.length !== 1)
      throw Error('candidate changes exceed allowed path');
    const [diff] = comparison.diffs;
    if (!diff || diff.new_path !== path || (diff.old_path !== path && diff.new_file !== true) ||
        diff.deleted_file || (diff.b_mode && diff.b_mode !== '100644'))
      throw Error('candidate changes exceed allowed path');
    const blob = await this.api<{ content_sha256: string }>(at(revision));
    if (blob.content_sha256 !== sha256(content)) throw Error('candidate content drifted');
    let mr = await lookup();
    let existed = true;
    if (!mr) {
      try {
        mr = await this.api<CandidateMr>(
          root + '/merge_requests',
          'POST',
          {
            source_branch: branch,
            target_branch: project.default_branch,
            title: subject,
            description: pathLine + '\n\n' + rationale,
          },
          'mr',
        );
        existed = false;
      } catch (error) {
        mr = await lookup();
        if (!mr) throw error;
      }
    }
    if (mr.state === 'opened') {
      const candidates = await this.list<{ iid: number; source_branch: string; description: string | null }>(
        root + '/merge_requests?state=opened&target_branch=' + encodeURIComponent(project.default_branch),
      );
      for (const other of candidates) {
        if (
          other.iid !== mr.iid &&
          other.source_branch.startsWith('detent/' + track + '-') &&
          (other.description?.startsWith(pathLine + '\n') || other.description?.startsWith(sourceLine + '\n'))
        ) {
          await this.api(root + '/merge_requests/' + other.iid, 'PUT', { state_event: 'close' }, 'mr');
        }
      }
    }
    return { url: mr.web_url, iid: mr.iid, sha: revision, state: mr.state, existed };
  }
  async skillCandidate(repo: number, source: string, path: string, content: string, title: string) {
    const mr = await this.candidate(repo, source, path, content, title, 'skills').catch((error) => {
      throw Error(redact(error instanceof Error ? error.message : 'skill candidate MR failed'));
    });
    if (mr.state !== 'opened') return { mr, pipelineUrl: undefined };
    try {
      const project = await this.project(repo);
      const pipeline = await this.ensureCandidateGate(repo, project.default_branch, {
        purpose: 'skills', mr_iid: mr.iid, head_sha: mr.sha,
      });
      return { mr, pipelineUrl: pipeline.web_url };
    } catch (error) {
      const reason = redact(error instanceof Error ? error.message : 'unknown');
      throw Error(`skill candidate MR ${mr.url} created, but launching protected gate pipeline failed: ${reason}`);
    }
  }
  async evidence(key: Key, url: string, trustedJobId?: number, ciProjectId?: number) {
    const project = await this.project(key.projectId);
    let prefix = project.web_url + '/-/';
    let jobProject = key.projectId;
    if (!url.startsWith(prefix) && ciProjectId && ciProjectId !== key.projectId) {
      prefix = (await this.project(ciProjectId)).web_url + '/-/';
      jobProject = ciProjectId;
    }
    if (!url.startsWith(prefix)) throw new Error('unverifiable evidence');
    const tail = url.slice(prefix.length);
    const job = /^jobs\/(\d+)$/.exec(tail);
    const commit = /^commit\/([a-f0-9]{40})$/.exec(tail);
    const pipeline = /^pipelines\/(\d+)$/.exec(tail);
    const note = /^issues\/(\d+)#note_(\d+)$/.exec(tail);
    if (jobProject !== key.projectId && !job) throw new Error('unverifiable evidence');
    if (job) {
      if (trustedJobId && Number(job[1]) !== trustedJobId) throw new Error('execution mismatch');
      const obj = await this.api<{ web_url: string; status: string }>(
        `/projects/${jobProject}/jobs/${job[1]}`,
      );
      if (obj.web_url === url && ['success', 'failed'].includes(obj.status)) return;
    } else if (commit || pipeline) {
      const path = commit ? 'repository/commits/' + commit[1] : 'pipelines/' + pipeline![1];
      const obj = await this.api<{ web_url: string }>(`/projects/${key.projectId}/${path}`);
      if (obj.web_url === url) return;
    } else if (note && Number(note[1]) === key.issueIid) {
      const obj = await this.api<Note>(issuePath(key) + '/notes/' + note[2]);
      if (
        obj.id === Number(note[2]) &&
        (obj.author.id === this.botId ||
          (obj.body.startsWith('### 发布验收 · ') && obj.body.includes('<!-- detent-verification:')))
      )
        return;
    }
    throw new Error('unverifiable evidence');
  }
}
