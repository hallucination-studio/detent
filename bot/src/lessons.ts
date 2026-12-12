import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { Binding } from './auth.js';
import { GitLab, sha256 } from './gitlab.js';
import { lessonCard, plain, redact } from './issue-ux.js';

const word = z.string().trim().min(1).max(120);
const prose = z.string().trim().min(1).max(6000);
export const lessonInput = z.object({
  execution_id: word,
  service: word,
  env: word,
  task_type: word,
  conclusion: prose,
  applicability: prose,
  evidence_urls: z.array(z.url()).min(1).max(15),
  supersedes_lesson_id: word.optional(),
  sop_improvement_hint: prose.optional(),
  skill_proposal: z
    .strictObject({
      target_path: z.string().regex(/^skills\/(?:[\w-]+\/)*[\w-]+\.md$/),
      title: word,
      rationale: prose,
      content: prose,
    })
    .optional(),
});
export const searchInput = z.object({
  service: word.optional()
    .describe('Optional exact service slug; omit to browse all authorized active lessons.'),
  limit: z.int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(120).optional()
    .describe('Opaque pagination cursor from next_cursor.'),
});
type Lesson = z.infer<typeof lessonInput>;
export class Lessons {
  constructor(
    private db: DatabaseSync,
    private gl: GitLab,
    private repo: number,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS lessons (
      id TEXT PRIMARY KEY, source_project INTEGER NOT NULL, issue INTEGER NOT NULL, execution TEXT NOT NULL,
      service TEXT NOT NULL, env TEXT NOT NULL, task TEXT NOT NULL, body TEXT NOT NULL, url TEXT NOT NULL,
      note_url TEXT, replaces TEXT UNIQUE, state TEXT NOT NULL, updated TEXT NOT NULL, UNIQUE(source_project,issue,execution));
      DROP TABLE IF EXISTS lesson_search;`);
  }
  async record(actor: Binding, raw: Lesson, evidenceAllowlist: string[]) {
    const data = lessonInput.parse(raw);
    if (
      actor.speakerId !== 0 ||
      actor.eventKind !== 'verification_result' ||
      actor.triggerEventId !== 'execution:' + data.execution_id
    )
      throw new Error('access_denied');
    if (redact(JSON.stringify(data)) !== JSON.stringify(data)) throw new Error('sensitive lesson content');
    const verified: string[] = [];
    for (const url of data.evidence_urls) {
      if (!evidenceAllowlist.includes(url)) throw new Error('evidence not attested for execution');
      try {
        await this.gl.evidence(actor, url, undefined, this.repo);
        verified.push(url);
      } catch {
        /* Only verified evidence may enter a lesson. */
      }
    }
    if (!verified.length) throw Error('unverifiable evidence');
    data.evidence_urls = verified;
    const issue = await this.gl.issue(actor);
    const id = sha256(JSON.stringify([actor.projectId, actor.issueIid, data.execution_id]));
    let item: Lesson = data;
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
    let mr: string | undefined;
    if (item.skill_proposal) {
      const p = item.skill_proposal;
      const candidate = await this.gl.candidate(
        this.repo, issue.web_url, p.target_path, p.content, p.title, 'skills',
      );
      mr = candidate.url;
      if (candidate.state === 'opened' && !existing?.note_url) {
        const project = await this.gl.project(this.repo);
        try {
          await this.gl.ensureCandidateGate(this.repo, project.default_branch, {
            purpose: 'skills',
            mr_iid: candidate.iid,
            head_sha: candidate.sha,
          });
        } catch (error) {
          const reason = redact(error instanceof Error ? error.message : 'unknown');
          throw Error(`skill candidate MR ${mr} created, but launching protected gate pipeline failed: ${reason}`);
        }
      }
      links.push(`[知识契约候选 MR](${mr})`);
    }
    if (item.sop_improvement_hint)
      links.push('待工单发起人确认的流程建议 · ' + plain(item.sop_improvement_hint));
    const note = await this.gl.putNote(
      actor,
      'lesson:' + id,
      lessonCard(
        item.conclusion,
        [item.service, item.env, item.task_type, item.applicability].join(' / '),
        item.evidence_urls,
        links,
      ),
    );
    const url = issue.web_url + '#note_' + note;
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
    return {
      lesson_id: id,
      issue_comment_url: url,
      skill_mr_url: mr,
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
        evidence_urls: data.evidence_urls,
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
    if (!row || !(await this.gl.permits(actor.speakerId, Number(row.source_project))))
      throw new Error('access_denied');
    const data: Lesson = JSON.parse(String(row.body));
    return { conclusion: data.conclusion, note: String(row.note_url), evidence: data.evidence_urls };
  }
}
