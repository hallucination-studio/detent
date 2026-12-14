import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { SKILL_PATH_PATTERN } from '../../policy/skill-verify.js';
import { loadPolicy, servicesForProject, sha } from '../../policy/release.js';
import type { Binding } from './auth.js';
import { GitLab, issuePath, sha256, type Note } from './gitlab.js';
import { lessonCard, plain, redact } from './issue-ux.js';

const word = z.string().trim().min(1).max(120);
const prose = z.string().trim().min(1).max(6000);
export const lessonInput = z.object({
  verification_level: z.enum(['execution', 'incident', 'postmortem']).default('execution'),
  execution_id: word.optional().describe('Required only for execution lessons. Incident and postmortem anchors are server-derived.'),
  service: word,
  env: word,
  task_type: word,
  conclusion: prose,
  applicability: prose,
  evidence_urls: z.array(z.url()).min(1).max(15),
  resolution_evidence_urls: z.array(z.url()).min(1).max(15).optional()
    .describe('Required only for postmortems. Recovery evidence must belong to this Issue.'),
  supersedes_lesson_id: word.optional(),
  sop_improvement_hint: prose.optional(),
  skill_proposal: z
    .strictObject({
      target_path: z.string().regex(SKILL_PATH_PATTERN),
      title: word,
      rationale: prose,
      content: prose,
    })
    .optional(),
}).superRefine((data, ctx) => {
  if (data.verification_level === 'execution' && !data.execution_id)
    ctx.addIssue({ code: 'custom', path: ['execution_id'], message: 'execution_id required' });
  if (data.verification_level === 'postmortem' && !data.resolution_evidence_urls)
    ctx.addIssue({ code: 'custom', path: ['resolution_evidence_urls'], message: 'resolution_evidence_urls required' });
  if (data.verification_level !== 'postmortem' && data.resolution_evidence_urls)
    ctx.addIssue({ code: 'custom', path: ['resolution_evidence_urls'], message: 'postmortem required' });
});
export const searchInput = z.object({
  service: word.optional()
    .describe('Optional exact service slug; omit to browse all authorized active lessons.'),
  limit: z.int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(120).optional()
    .describe('Opaque pagination cursor from next_cursor.'),
});
type Lesson = z.infer<typeof lessonInput>;
const pipelineEvent = z.object({
  pipeline_id: z.int().positive(),
  origin: z.enum(['mr_pipeline', 'delivery_parent', 'delivery_child']),
  failed_jobs: z.array(z.object({})),
});
type PipelineEvent = z.infer<typeof pipelineEvent>;
type Reference = { project_id: number; iid: number };
type MergeRequest = Reference & {
  web_url: string;
  state: string;
  sha?: string;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
  head_pipeline?: { id: number } | null;
};
type Pipeline = { id: number; project_id?: number; sha?: string };
type Run = Pipeline & { web_url: string; status: string; pipeline?: Pipeline };

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw Error('unverifiable evidence');
}

function requireRunStatus(status: string, recovery: boolean) {
  requireEvidence(recovery ? status === 'success' : ['failed', 'canceled'].includes(status));
}

function ignoreMissingReference(error: unknown) {
  if (error instanceof Error && 'status' in error && error.status === 404) return undefined;
  throw error;
}

// All caches are scoped to one recording attempt and one authenticated Issue.
async function verifyProblemEvidence(
  db: DatabaseSync, gl: GitLab, repo: number, actor: Binding, data: Lesson, event?: PipelineEvent,
) {
  const { projectId, issueIid } = actor;
  const prefix = '/projects/' + projectId;
  const [project, issue] = await Promise.all([gl.project(projectId), gl.issue(actor)]);
  requireEvidence(project.id === projectId && issue.iid === issueIid);
  const delivery = new Set<number>();
  const executionPrefix = `detent-${projectId}-${issueIid}-`;
  const proposalPipelines = new Map<string, number>();
  const commits = new Set<string>();
  const mrPipelines = new Set<number>();
  for (const row of db.prepare('SELECT hash,pipeline,manifest FROM proposals WHERE project=? AND issue=?')
    .all(projectId, issueIid)) {
    const pipeline = Number(row.pipeline);
    if (Number.isSafeInteger(pipeline) && pipeline > 0) {
      delivery.add(pipeline);
      if (typeof row.hash === 'string' && /^[a-f0-9]{64}$/.test(row.hash))
        proposalPipelines.set(executionPrefix + row.hash.slice(0, 24), pipeline);
    }
    const gitSha = JSON.parse(String(row.manifest)).git_sha;
    if (sha.safeParse(gitSha).success) commits.add(gitSha);
  }
  const parents = [...delivery];
  const children = new Map<number, Set<number>>();
  if (event?.origin === 'mr_pipeline') mrPipelines.add(event.pipeline_id);
  else if (event) delivery.add(event.pipeline_id);

  async function ownsDelivery(id: number, proposalParent?: number) {
    if (proposalParent === undefined ? delivery.has(id) : id === proposalParent) return true;
    for (const parent of proposalParent === undefined ? parents : [proposalParent]) {
      if (!children.has(parent)) {
        const bridges = await gl.list<{ downstream_pipeline?: Pipeline | null }>(
          '/projects/' + repo + '/pipelines/' + parent + '/bridges',
        );
        const ids = new Set<number>();
        for (const { downstream_pipeline: child } of bridges)
          if (child?.project_id === repo) ids.add(child.id);
        children.set(parent, ids);
      }
      if (children.get(parent)!.has(id)) return true;
    }
    return false;
  }

  const linked = new Set<number>();
  const mentioned = new Set<number>();
  let linksLoaded = false;
  async function loadLinks() {
    if (linksLoaded) return;
    const notes = await gl.notes(actor);
    const text = [issue.title, issue.description, ...notes.map((note) => note.body)].join('\n');
    const issues = new Set([issueIid]);
    for (const [, kind, iid] of text.matchAll(/(?<![\w/.-])([#!])([1-9]\d*)\b/g))
      if (Number.isSafeInteger(Number(iid))) (kind === '#' ? issues : mentioned).add(Number(iid));
    for (const [url, iid] of text.matchAll(/https?:\/\/[^\s()<>]+\/-\/merge_requests\/([1-9]\d*)\b/g))
      if (url === project.web_url + '/-/merge_requests/' + iid && Number.isSafeInteger(Number(iid)))
        mentioned.add(Number(iid));
    for (const iid of mentioned) linked.add(iid);
    for (const number of issues) {
      const request = gl.list<Reference>(prefix + '/issues/' + number + '/related_merge_requests');
      const related = await (number === issueIid ? request : request.catch(ignoreMissingReference));
      for (const mr of related ?? []) if (mr.project_id === projectId) linked.add(mr.iid);
    }
    linksLoaded = true;
  }

  async function ownsMr(iid: number) {
    requireEvidence(Number.isSafeInteger(iid) && iid > 0);
    await loadLinks();
    if (linked.has(iid)) return true;
    const closed = await gl.list<Reference>(prefix + '/merge_requests/' + iid + '/closes_issues');
    return closed.some((item) => item.project_id === projectId && item.iid === issueIid);
  }
  const mrs = new Map<number, MergeRequest>();
  async function readMr(iid: number) {
    requireEvidence(Number.isSafeInteger(iid) && iid > 0);
    if (!mrs.has(iid)) {
      const mr = await gl.api<MergeRequest>(prefix + '/merge_requests/' + iid);
      requireEvidence(mr.iid === iid && mr.project_id === projectId);
      mrs.set(iid, mr);
    }
    return mrs.get(iid)!;
  }
  async function requireBusinessCommit(commit?: string, pipelineId?: number) {
    if ((pipelineId && mrPipelines.has(pipelineId)) || (commit && commits.has(commit))) return;
    await loadLinks();
    for (const iid of linked) {
      // A stale mention is not evidence. Direct MR URLs always use readMr without this fallback.
      const mr = await (mentioned.has(iid) ? readMr(iid).catch(ignoreMissingReference) : readMr(iid));
      if (!mr) {
        linked.delete(iid);
        continue;
      }
      if (mr.head_pipeline?.id) mrPipelines.add(mr.head_pipeline.id);
      for (const id of [mr.sha, mr.merge_commit_sha, mr.squash_commit_sha])
        if (id && sha.safeParse(id).success) commits.add(id);
      if ((pipelineId && mrPipelines.has(pipelineId)) || (commit && commits.has(commit))) return;
    }
    if (!commit && pipelineId) {
      const pipeline = await gl.api<Pipeline>(prefix + '/pipelines/' + pipelineId);
      requireEvidence(pipeline.id === pipelineId && (pipeline.project_id === undefined || pipeline.project_id === projectId));
      commit = pipeline.sha;
    }
    const id = sha.parse(commit);
    if (commits.has(id)) return;
    const related = await gl.list<Reference>(prefix + '/repository/commits/' + id + '/merge_requests');
    for (const mr of related) {
      if (mr.project_id === projectId && await ownsMr(mr.iid)) {
        commits.add(id);
        return;
      }
    }
    throw Error('unverifiable evidence');
  }
  let defaultSha: string | undefined;
  async function requireProtected(commit: string) {
    if (!defaultSha) {
      requireEvidence(project.default_branch);
      const branch = await gl.api<{ protected: boolean; commit: { id: string } }>(
        prefix + '/repository/branches/' + encodeURIComponent(project.default_branch),
      );
      requireEvidence(branch.protected === true);
      defaultSha = sha.parse(branch.commit.id);
    }
    const refs = new URLSearchParams([['refs[]', commit], ['refs[]', defaultSha]]);
    const base = await gl.api<{ id: string }>(prefix + '/repository/merge_base?' + refs);
    requireEvidence(base.id === commit);
  }

  let ciProject = repo === projectId ? project : undefined;
  async function deliveryProject() {
    ciProject ??= await gl.project(repo);
    requireEvidence(ciProject.id === repo);
    return ciProject;
  }

  async function readRun(owner: typeof project, url: string, id: number, job: boolean) {
    const path = (job ? '/jobs/' : '/pipelines/') + id;
    requireEvidence(Number.isSafeInteger(id) && id > 0 && url === owner.web_url + '/-' + path);
    const object = await gl.api<Run>('/projects/' + owner.id + path);
    requireEvidence(object.web_url === url && object.id === id &&
      (object.project_id === undefined || object.project_id === owner.id));
    const pipeline = job ? object.pipeline : object;
    requireEvidence(pipeline && Number.isSafeInteger(pipeline.id) && pipeline.id > 0 &&
      (pipeline.project_id === undefined || pipeline.project_id === owner.id));
    return { object, pipeline };
  }

  const ciAuthors = new Set<number>();
  async function verifyReceipt(noteId: number, recovery: boolean) {
    const receipt = await gl.api<Note>(issuePath(actor) + '/notes/' + noteId);
    const authorId = receipt.author.id;
    requireEvidence(receipt.id === noteId && receipt.system === false &&
      Number.isSafeInteger(authorId) && authorId > 0 && authorId !== actor.speakerId && authorId !== gl.botId);
    const heading = /^### 发布验收 · (SUCCEEDED|FAILED|ROLLED_BACK|BLOCKED|CANCELED|PENDING_RECONCILE)\r?\n/.exec(receipt.body);
    const marker = /\n<!-- detent-verification:([\w-]+):[a-z][a-z0-9_-]{0,62}:([A-Z_]+) -->\s*$/.exec(receipt.body);
    requireEvidence(heading && marker && heading[1] === marker[2] && (heading[1] === 'SUCCEEDED') === recovery);

    // deploy-verify writes the 24-character manifest prefix. Callbacks use the scoped execution ID.
    const externalId = /^[a-f0-9]{24}$/.test(marker[1]) ? executionPrefix + marker[1] : marker[1];
    const parent = proposalPipelines.get(externalId);
    requireEvidence(parent !== undefined);
    const links = [...receipt.body.matchAll(/\[受保护作业\]\(([^)\s]+)\)/g)];
    requireEvidence(links.length === 1);
    const jobUrl = links[0][1];
    const jobId = /\/-\/jobs\/([1-9]\d*)$/.exec(jobUrl);
    requireEvidence(jobId);
    // Multi-project CE installations can use a Maintainer service account for protected CI.
    if (!ciAuthors.has(authorId)) {
      const author = await gl.user(authorId);
      requireEvidence(author.id === authorId && author.state === 'active');
      if (author.bot !== true) {
        const member = await gl.api<{ id: number; state: string; access_level: number }>(
          `/projects/${repo}/members/all/${authorId}`,
        );
        requireEvidence(member.id === authorId && member.state === 'active' &&
          Number.isSafeInteger(member.access_level) && member.access_level >= 40);
      }
      ciAuthors.add(authorId);
    }
    const { object, pipeline } = await readRun(await deliveryProject(), jobUrl, Number(jobId[1]), true);
    requireRunStatus(object.status, recovery);
    requireEvidence(await ownsDelivery(pipeline.id, parent));
    return `note:${projectId}:${issueIid}:${noteId}`;
  }

  async function verify(url: string, recovery: boolean) {
    const owner = url.startsWith(project.web_url + '/-/') ? project : await deliveryProject();
    const start = owner.web_url + '/-/';
    requireEvidence(url.startsWith(start));
    const tail = url.slice(start.length);
    const run = /^(jobs|pipelines)\/([1-9]\d*)$/.exec(tail);
    if (run) {
      const job = run[1] === 'jobs';
      const { object, pipeline } = await readRun(owner, url, Number(run[2]), job);
      requireRunStatus(object.status, recovery);
      if (owner.id === repo && await ownsDelivery(pipeline.id))
        return job ? `gate:${repo}:${object.id}` : `gate:${repo}:pipeline:${object.id}`;
      requireEvidence(owner.id === projectId);
      await requireBusinessCommit(pipeline.sha, pipeline.id);
      return `ci:${projectId}:${pipeline.id}` + (job ? ':' + object.id : '');
    }
    requireEvidence(owner.id === projectId);
    const note = /^issues\/([1-9]\d*)#note_([1-9]\d*)$/.exec(tail);
    if (note) {
      requireEvidence(Number(note[1]) === issueIid);
      requireEvidence(Number.isSafeInteger(Number(note[2])));
      return verifyReceipt(Number(note[2]), recovery);
    }
    requireEvidence(recovery);
    const fix = /^merge_requests\/([1-9]\d*)$/.exec(tail);
    if (fix) {
      const mr = await readMr(Number(fix[1]));
      requireEvidence(mr.web_url === url && mr.state === 'merged' && await ownsMr(mr.iid));
      await requireProtected(sha.parse(mr.merge_commit_sha ?? mr.squash_commit_sha));
    } else {
      const commit = /^commit\/([a-f0-9]{40})$/.exec(tail);
      requireEvidence(commit);
      const obj = await gl.api<{ web_url: string; id: string }>(prefix + '/repository/commits/' + commit[1]);
      requireEvidence(obj.web_url === url && obj.id === commit[1]);
      await requireBusinessCommit(obj.id);
      await requireProtected(obj.id);
    }
    return url;
  }

  const failures = new Set<string>();
  for (const url of data.evidence_urls) failures.add(await verify(url, false));
  for (const url of data.resolution_evidence_urls ?? []) await verify(url, true);
  const anchors = [...failures].sort();
  const joined = anchors.join('+');
  const hash = sha256(anchors.join('\n'));
  const base = data.verification_level === 'postmortem' ? 'postmortem:' + hash :
    joined.length <= 96 ? joined : 'incident:' + hash.slice(0, 32);
  const revision = data.supersedes_lesson_id ? ':rev:' + sha256(data.supersedes_lesson_id).slice(0, 16) : '';
  return { issue, execution: base + revision };
}

export function isSkillProposalTurn(actor: Binding) {
  return (actor.speakerId === 0 && actor.eventKind === 'verification_result') ||
    (actor.speakerId > 0 && actor.eventKind === 'issue_comment');
}

export class Lessons {
  constructor(
    private db: DatabaseSync,
    private gl: GitLab,
    private repo: number,
    private root = process.cwd(),
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS lessons (
      id TEXT PRIMARY KEY, source_project INTEGER NOT NULL, issue INTEGER NOT NULL, execution TEXT NOT NULL,
      service TEXT NOT NULL, env TEXT NOT NULL, task TEXT NOT NULL, body TEXT NOT NULL, url TEXT NOT NULL,
      note_url TEXT, replaces TEXT UNIQUE, state TEXT NOT NULL, updated TEXT NOT NULL, UNIQUE(source_project,issue,execution));
      DROP TABLE IF EXISTS lesson_search;`);
  }
  private runningEvent(actor: Binding) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='inbox'").get()) return;
    const job = this.db.prepare("SELECT payload FROM inbox WHERE issue_key=? AND event_id=? AND phase='running'")
      .get(actor.projectId + ':' + actor.issueIid, actor.triggerEventId);
    if (!job) return;
    const payload = JSON.parse(String(job.payload));
    if (payload.actor && (payload.actor.eventKind !== actor.eventKind || payload.actor.speakerId !== 0 ||
      payload.actor.projectId !== actor.projectId || payload.actor.issueIid !== actor.issueIid ||
      payload.actor.triggerEventId !== actor.triggerEventId)) return;
    return payload.event;
  }

  verificationEvidence(actor: Binding) {
    const event = this.runningEvent(actor);
    const urls = z.array(z.url()).min(1).safeParse(event?.evidence_urls);
    if (!urls.success) throw Error('verification callback required');
    return urls.data;
  }

  async requireSkillProject(actor: Binding) {
    const project = await this.gl.project(actor.projectId);
    const source = { projectId: actor.projectId, pathWithNamespace: project.path_with_namespace };
    if (!servicesForProject(loadPolicy(this.root), source).length) throw Error('service_project_denied');
  }

  private async verify(actor: Binding, data: Lesson, evidenceAllowlist?: string[]) {
    if (data.skill_proposal && !isSkillProposalTurn(actor)) throw Error('access_denied');
    if (data.verification_level === 'execution') {
      if (actor.speakerId !== 0 || actor.eventKind !== 'verification_result' || !data.execution_id ||
        actor.triggerEventId !== 'execution:' + data.execution_id) throw Error('access_denied');
      const attested = evidenceAllowlist ?? this.verificationEvidence(actor);
      if (data.evidence_urls.some((url) => !attested.includes(url))) throw Error('evidence not attested for execution');
      const verified: string[] = [];
      for (const url of data.evidence_urls) {
        try {
          await this.gl.evidence(actor, url, undefined, this.repo);
          verified.push(url);
        } catch {
          /* Only verified evidence may enter an execution lesson. */
        }
      }
      if (!verified.length) throw Error('unverifiable evidence');
      data.evidence_urls = verified;
      return { issue: await this.gl.issue(actor), execution: data.execution_id };
    }
    let event: PipelineEvent | undefined;
    if (actor.speakerId === 0 && actor.eventKind === 'pipeline_event' && data.verification_level === 'incident') {
      const result = pipelineEvent.safeParse(this.runningEvent(actor));
      if (!result.success) throw Error('access_denied');
      event = result.data;
    } else if (!(actor.speakerId > 0 && actor.eventKind === 'issue_comment')) throw Error('access_denied');
    try {
      return await verifyProblemEvidence(this.db, this.gl, this.repo, actor, data, event);
    } catch (cause) {
      throw Error('unverifiable evidence', { cause });
    }
  }

  async record(actor: Binding, raw: z.input<typeof lessonInput>, evidenceAllowlist?: string[]) {
    const data = lessonInput.parse(raw);
    if (data.verification_level !== 'execution') delete data.execution_id;
    if (redact(JSON.stringify(data)) !== JSON.stringify(data)) throw new Error('sensitive lesson content');
    const { issue, execution } = await this.verify(actor, data, evidenceAllowlist);
    data.execution_id = execution;
    const id = sha256(JSON.stringify([actor.projectId, actor.issueIid, execution]));
    let item: Lesson & { skill_mr_url?: string } = data;
    const existing = this.db.prepare('SELECT body,note_url FROM lessons WHERE id=?').get(id);
    if (existing) item = JSON.parse(String(existing.body));
    else {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (data.supersedes_lesson_id) {
          const old = this.db
            .prepare(
              "SELECT id FROM lessons WHERE id=? AND source_project=? AND service=? AND env=? AND task=? AND state='active' AND note_url IS NOT NULL",
            )
            .get(data.supersedes_lesson_id, actor.projectId, data.service, data.env, data.task_type);
          if (!old) throw new Error('supersedes domain mismatch');
        }
        this.db
          .prepare(
            "INSERT INTO lessons(id,source_project,issue,execution,service,env,task,body,url,replaces,state,updated) VALUES(?,?,?,?,?,?,?,?,?,?,'active',?)",
          )
          .run(
            id,
            actor.projectId,
            actor.issueIid,
            data.execution_id,
            data.service,
            data.env,
            data.task_type,
            JSON.stringify(data),
            issue.web_url,
            data.supersedes_lesson_id ?? null,
            new Date().toISOString(),
          );
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
    const links: string[] = [];
    if (item.supersedes_lesson_id) {
      const old = this.db
        .prepare('SELECT coalesce(note_url,url) AS link FROM lessons WHERE id=?')
        .get(item.supersedes_lesson_id);
      if (old) links.push(`[取代的经验](${old.link})`);
    }
    if (item.sop_improvement_hint)
      links.push('待工单发起人确认的流程建议 · ' + plain(item.sop_improvement_hint));
    const publish = async (mr?: string) => {
      const note = await this.gl.putNote(
        actor, 'lesson:' + id,
        lessonCard(
          item.conclusion,
          [item.service, item.env, item.task_type, item.applicability].join(' / '),
          item.evidence_urls,
          mr ? [...links, `[知识契约候选 MR](${mr})`] : links,
          item.verification_level, item.resolution_evidence_urls,
        ),
      );
      return issue.web_url + '#note_' + note;
    };

    let url = existing?.note_url ? String(existing.note_url) : await publish();
    if (!existing?.note_url) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('UPDATE lessons SET note_url=? WHERE id=?').run(url, id);
        if (item.supersedes_lesson_id)
          this.db.prepare("UPDATE lessons SET state='superseded' WHERE id=?").run(item.supersedes_lesson_id);
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
    // The verified retrospective remains visible even if the optional candidate needs a retry.
    if (item.skill_proposal && !item.skill_mr_url && isSkillProposalTurn(actor)) {
      await this.requireSkillProject(actor);
      const p = item.skill_proposal;
      const { mr } = await this.gl.skillCandidate(this.repo, issue.web_url, p.target_path, p.content, p.title);
      url = await publish(mr.url);
      item.skill_mr_url = mr.url;
      this.db.prepare('UPDATE lessons SET body=?,note_url=? WHERE id=?').run(JSON.stringify(item), url, id);
    }
    return {
      lesson_id: id,
      issue_comment_url: url,
      skill_mr_url: item.skill_mr_url,
      status: existing ? 'already_recorded' : 'recorded',
    };
  }
  async find(actor: Binding, raw: z.input<typeof searchInput>) {
    const q = searchInput.parse(raw);
    const clauses = ["state='active'", 'note_url IS NOT NULL'];
    const args: (string | number)[] = [];
    if (q.service) {
      clauses.push('service=?');
      args.push(q.service);
    }
    if (q.cursor !== undefined) {
      const cursor = /^([01]):([1-9]\d*)$/.exec(q.cursor);
      if (!cursor) throw Error('invalid_cursor');
      const [, rank, rowid] = cursor;
      clauses.push('((source_project=?) < ? OR ((source_project=?) = ? AND rowid < ?))');
      args.push(actor.projectId, Number(rank), actor.projectId, Number(rank), Number(rowid));
    }
    const sql = `SELECT rowid, id, source_project, body, url, note_url, updated FROM lessons
      WHERE ${clauses.join(' AND ')} ORDER BY (source_project=?) DESC, rowid DESC`;
    const permitted = new Map<number, Promise<boolean>>();
    const rows = [];
    for (const row of this.db.prepare(sql).iterate(...args, actor.projectId)) {
      const sourceProject = Number(row.source_project);
      if (actor.speakerId === 0) {
        if (sourceProject !== actor.projectId) continue;
      } else {
        if (!permitted.has(sourceProject))
          permitted.set(sourceProject, this.gl.permits(actor.speakerId, sourceProject));
        if (!(await permitted.get(sourceProject))) continue;
      }
      rows.push(row);
      if (rows.length > q.limit) break;
    }
    let next_cursor = null;
    if (rows.length > q.limit) {
      rows.pop();
      const last = rows.at(-1)!;
      next_cursor = `${Number(last.source_project) === actor.projectId ? 1 : 0}:${last.rowid}`;
    }
    const lessons = rows.map((row) => {
      const data: Lesson = JSON.parse(String(row.body));
      return {
        lesson_id: String(row.id),
        source_issue_url: String(row.url),
        issue_comment_url: String(row.note_url),
        updated_at: String(row.updated),
        service: data.service,
        env: data.env,
        task_type: data.task_type,
        conclusion: data.conclusion,
        applicability: data.applicability,
        verification_level: data.verification_level ?? 'execution',
        evidence_urls: data.evidence_urls,
        ...(data.resolution_evidence_urls?.length ? { resolution_evidence_urls: data.resolution_evidence_urls } : {}),
      };
    });
    return { lessons, next_cursor };
  }
  async citation(actor: Binding, id: string) {
    const row = this.db
      .prepare(
        "SELECT source_project,note_url,body FROM lessons WHERE id=? AND state='active' AND note_url IS NOT NULL",
      )
      .get(id);
    if (!row || (actor.speakerId === 0
      ? Number(row.source_project) !== actor.projectId
      : !(await this.gl.permits(actor.speakerId, Number(row.source_project)))))
      throw new Error('access_denied');
    const data: Lesson = JSON.parse(String(row.body));
    return { conclusion: data.conclusion, note: String(row.note_url), evidence: data.evidence_urls };
  }
}
