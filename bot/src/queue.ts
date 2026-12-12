import { DatabaseSync } from 'node:sqlite';
import type { Job } from './auth.js';

type Row = { seq: number; payload: string; phase: string; execution_id: string | null };
export class Inbox {
  readonly db: DatabaseSync;
  private readonly owner: DatabaseSync;
  private running = new Set<string>();
  private tasks = new Set<Promise<void>>();
  private stopped = false;

  constructor(
    path: string,
    private consume: (job: Job) => Promise<void>,
    private blocked: (job: Job, reason: string) => Promise<void>,
    private concurrency = 4,
  ) {
    // SQLite releases this process-wide dispatcher lock on process death.
    this.owner = new DatabaseSync(path === ':memory:' ? path : path + '.owner');
    try {
      this.owner.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      this.owner.close();
      throw error;
    }
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS inbox(seq INTEGER PRIMARY KEY, issue_key TEXT NOT NULL,
        event_id TEXT NOT NULL, execution_id TEXT, payload TEXT NOT NULL, phase TEXT NOT NULL,
        UNIQUE(issue_key,event_id), UNIQUE(issue_key,execution_id));
      CREATE INDEX IF NOT EXISTS inbox_ready ON inbox(phase,seq);
      UPDATE inbox SET phase='interrupted' WHERE phase='running';`);
  }

  put(job: Job, executionId?: string): boolean {
    const { projectId, issueIid, triggerEventId } = job.actor;
    const key = `${projectId}:${issueIid}`;
    const insert = () => !!this.db
      .prepare(
        "INSERT OR IGNORE INTO inbox(issue_key,event_id,execution_id,payload,phase) VALUES(?,?,?,?,'ready')",
      )
      .run(key, triggerEventId, executionId ?? null, JSON.stringify(job)).changes;
    const { pipeline_id, status, origin } = job.event;
    if (job.actor.eventKind !== 'pipeline_event' || typeof pipeline_id !== 'number') return insert();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ready = this.db.prepare(`
        SELECT seq, json_extract(payload,'$.event.status') AS status, json_extract(payload,'$.event.origin') AS origin
        FROM inbox WHERE issue_key=? AND phase='ready' AND json_extract(payload,'$.actor.eventKind')='pipeline_event'
          AND json_extract(payload,'$.event.pipeline_id')=?`).all(key, pipeline_id);
      if (status === 'failed' || status === 'canceled') {
        for (const row of ready) {
          if (row.status === 'manual')
            this.db.prepare("UPDATE inbox SET phase='done',payload='{}' WHERE seq=?").run(row.seq);
        }
      }
      const duplicate = ready.some((row) => row.status === status && row.origin === (origin ?? null));
      const inserted = !duplicate && insert();
      this.db.exec('COMMIT');
      return inserted;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  start(): void {
    if (this.stopped) return;
    const keys = this.db
      .prepare(
        "SELECT issue_key FROM inbox WHERE phase IN ('ready','interrupted') GROUP BY issue_key ORDER BY MIN(seq)",
      )
      .all();
    for (const { issue_key } of keys) {
      if (this.running.size >= this.concurrency) break;
      const key = String(issue_key);
      if (this.running.has(key)) continue;
      this.running.add(key);
      const task = this.drain(key).finally(() => {
        this.running.delete(key);
        this.tasks.delete(task);
        if (!this.stopped) this.start();
      });
      this.tasks.add(task);
    }
  }

  private async drain(key: string) {
    while (!this.stopped) {
      const pending = this.db
        .prepare(
          "SELECT seq,payload,phase,execution_id FROM inbox WHERE issue_key=? AND phase IN ('ready','interrupted') ORDER BY seq",
        )
        .all(key) as Row[];
      const rows = pending.map(({ payload, ...row }) => ({ ...row, job: JSON.parse(payload) as Job }));
      if (!rows.length) return;

      // Concurrent webhooks can arrive out of order. Only reorder contiguous runs of fresh notes.
      let start = 0;
      for (let end = 0; end <= rows.length; end++) {
        const row = rows[end];
        if (row?.phase === 'ready' && row.execution_id === null && typeof row.job.noteId === 'number') continue;
        if (end - start > 1) {
          const notes = rows.slice(start, end).sort((a, b) => a.job.noteId! - b.job.noteId! || a.seq - b.seq);
          for (let i = start; i < end; i++) rows[i] = notes[i - start];
        }
        start = end + 1;
      }

      const first = rows[0];
      let job = first.job;
      const seqs = [first.seq];
      if (first.phase === 'ready' && first.execution_id === null && job.actor.eventKind === 'issue_comment') {
        const messages = new Set([job.event.message]);
        for (let i = 1; i < rows.length; i++) {
          const next = rows[i];
          if (
            next.phase !== 'ready' ||
            next.execution_id !== null ||
            next.job.actor.eventKind !== 'issue_comment' ||
            next.job.actor.speakerId !== first.job.actor.speakerId
          ) break;
          seqs.push(next.seq);
          messages.add(next.job.event.message);
          job = next.job;
        }
        if (seqs.length > 1)
          job.event.message = [...messages].filter((m) => typeof m === 'string' && m.trim()).join('\n\n');
      }
      // Each UPDATE transitions the whole batch in a single SQLite transaction.
      const batch = JSON.stringify(seqs);
      const members = ' WHERE seq IN (SELECT value FROM json_each(?))';
      this.db.prepare("UPDATE inbox SET phase='running'" + members).run(batch);
      try {
        if (first.phase === 'interrupted') throw new Error('worker interrupted');
        await this.consume(job);
      } catch (error) {
        try {
          await this.blocked(job, error instanceof Error ? error.message : 'worker failed');
        } catch {
          this.db.prepare("UPDATE inbox SET phase='interrupted'" + members).run(batch);
          await new Promise((resolve) => setTimeout(resolve, 1000));
          continue;
        }
      }
      this.db.prepare("UPDATE inbox SET phase='done',payload='{}'" + members).run(batch);
    }
  }

  async idle() {
    while (this.tasks.size) await Promise.all(this.tasks);
  }

  async close() {
    this.stopped = true;
    await this.idle();
    this.db.close();
    this.owner.close();
  }
}
