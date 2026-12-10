import { DatabaseSync } from 'node:sqlite';
import type { Job } from './auth.js';

type Row = { seq: number; payload: string; phase: string };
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
    return !!this.db
      .prepare(
        "INSERT OR IGNORE INTO inbox(issue_key,event_id,execution_id,payload,phase) VALUES(?,?,?,?,'ready')",
      )
      .run(`${projectId}:${issueIid}`, triggerEventId, executionId ?? null, JSON.stringify(job)).changes;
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
      const row = this.db
        .prepare(
          "SELECT seq,payload,phase FROM inbox WHERE issue_key=? AND phase IN ('ready','interrupted') ORDER BY seq LIMIT 1",
        )
        .get(key) as Row | undefined;
      if (!row) return;
      const job = JSON.parse(row.payload) as Job;
      this.db.prepare("UPDATE inbox SET phase='running' WHERE seq=?").run(row.seq);
      try {
        if (row.phase === 'interrupted') throw new Error('worker interrupted');
        await this.consume(job);
      } catch (error) {
        try {
          await this.blocked(job, error instanceof Error ? error.message : 'worker failed');
        } catch {
          this.db.prepare("UPDATE inbox SET phase='interrupted' WHERE seq=?").run(row.seq);
          await new Promise((resolve) => setTimeout(resolve, 1000));
          continue;
        }
      }
      this.db.prepare("UPDATE inbox SET phase='done',payload='{}' WHERE seq=?").run(row.seq);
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
