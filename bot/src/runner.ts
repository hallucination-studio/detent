import { fork } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { chmod, chown, lstat, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Job } from './auth.js';
import type { WorkerJob } from './worker.js';

export type Runner = (job: Job, turnToken: string) => Promise<string>;
type Config = {
  dataRoot: string;
  patch: string;
  mcpUrl: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  users?: { first: number; count: number; gid: number };
};
export function issueRunner(cfg: Config): Runner {
  return async (job, token) => {
    const id = job.actor.projectId + '-' + job.actor.issueIid;
    const root = resolve(cfg.dataRoot, 'issues', id),
      cwd = join(root, 'worktree'),
      home = join(root, 'session-home');
    await mkdir(root, { recursive: true, mode: 0o711 });
    const users = cfg.users;
    let uid: number | undefined;
    if (users) {
      // Stable, non-recycled OS identities keep one issue's files private from every other worker.
      const sessions = new DatabaseSync(join(cfg.dataRoot, 'bot', 'inbox.sqlite'));
      try {
        sessions.exec(
          'CREATE TABLE IF NOT EXISTS sessions(slot INTEGER PRIMARY KEY, issue_key TEXT NOT NULL UNIQUE)',
        );
        sessions.prepare('INSERT OR IGNORE INTO sessions(issue_key) VALUES(?)').run(id);
        const slot = Number(sessions.prepare('SELECT slot FROM sessions WHERE issue_key=?').get(id)!.slot);
        uid = users.first + slot - 1;
        if (slot > users.count || uid === process.getuid?.() || uid < 1)
          throw Error('worker UID allocation unavailable');
      } finally {
        sessions.close();
      }
    }
    for (const dir of [cwd, home]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!(await lstat(dir)).isDirectory()) throw Error('invalid issue directory');
      if (uid !== undefined) {
        await chown(dir, uid, users!.gid);
        await chmod(dir, 0o700);
      }
    }
    const env: NodeJS.ProcessEnv = { HOME: home, BOT_MCP_URL: cfg.mcpUrl, BOT_TURN_TOKEN: token };
    for (const key of [
      'PATH',
      'LANG',
      'NODE_EXTRA_CA_CERTS',
      'SSL_CERT_FILE',
      'DEEPSEEK_API_KEY',
      'BOT_SKILLS_DIR',
    ]) {
      if (cfg.env[key]) env[key] = cfg.env[key];
    }
    const ts = import.meta.url.endsWith('.ts');
    const child = fork(fileURLToPath(new URL(ts ? './worker.ts' : './worker.js', import.meta.url)), [], {
      cwd,
      uid,
      gid: users?.gid,
      env,
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: ts ? ['--import', import.meta.resolve('tsx')] : [],
    });
    const request: WorkerJob = {
      cwd,
      home,
      patch: resolve(cfg.patch),
      sessionId: id,
      job,
      timeoutMs: cfg.timeoutMs,
    };
    return new Promise<string>((ok, fail) => {
      let reply: { text?: string; error?: string } | undefined;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        // A detached POSIX process group includes the SDK's runtime subprocess.
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        }
      }, cfg.timeoutMs);
      child.on('message', (m) => {
        reply = m as typeof reply;
      });
      child.once('error', (e) => {
        clearTimeout(timer);
        fail(e);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (timedOut) fail(Error('worker timeout'));
        else if (code !== 0 || typeof reply?.text !== 'string')
          fail(Error(reply?.error ?? 'worker interrupted'));
        else ok(reply.text);
      });
      child.send(request);
    });
  };
}
