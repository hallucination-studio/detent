import { fork } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, readlink, symlink, unlink } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Job } from './auth.js';
import type { WorkerJob } from './worker.js';

export type Runner = (job: Job, turnToken: string) => Promise<string>;
type Config = {
  dataRoot: string;
  patch: string;
  rulesRoot?: string;
  mcpUrl: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
};
function assertIsolatedDataRoot(dataRoot: string) {
  const resolved = resolve(dataRoot);
  let probe = resolved;
  while (!lstatSync(probe, { throwIfNoEntry: false })) probe = dirname(probe);
  for (let dir of new Set([resolved, realpathSync(probe)])) {
    for (;;) {
      if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false }))
        throw Error('BOT_DATA_ROOT must be outside any Git repository');
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
}

async function needsRuleLink(path: string, target: string) {
  try {
    if (!(await lstat(path)).isSymbolicLink()) throw Error('occupied worker rule path: ' + path);
    if ((await readlink(path)) === target) return false;
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return true;
}

export function issueRunner(cfg: Config): Runner {
  assertIsolatedDataRoot(cfg.dataRoot);
  const patch = resolve(cfg.patch);
  const { rulesRoot: published = dirname(dirname(patch)) } = cfg;
  const rulesRoot = resolve(published);
  return async (job, token) => {
    const id = `${job.actor.projectId}-${job.actor.issueIid}`;
    const root = resolve(cfg.dataRoot, 'issues', id),
      cwd = join(root, 'worktree'),
      home = join(root, 'session-home');
    for (const dir of [dirname(root), root, cwd, home]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!(await lstat(dir)).isDirectory()) throw Error('invalid issue directory');
      await chmod(dir, 0o700);
    }
    if (await needsRuleLink(join(cwd, 'AGENTS.md'), join(rulesRoot, 'dsh/AGENTS.md')))
      await symlink(join(rulesRoot, 'dsh/AGENTS.md'), join(cwd, 'AGENTS.md'));
    const env: NodeJS.ProcessEnv = { HOME: home, BOT_MCP_URL: cfg.mcpUrl, BOT_TURN_TOKEN: token };
    for (const key of [
      'PATH',
      'LANG',
      'NODE_EXTRA_CA_CERTS',
      'SSL_CERT_FILE',
      'DEEPSEEK_API_KEY',
      'DEEPSEEK_BASE_URL',
      'provider',
      'model',
      'BOT_SKILLS_DIR',
      'BOT_REASONING_EFFORT',
      'BOT_MAX_TOKENS',
      'BOT_THINKING_FORMAT',
      'BOT_THINKING_BUDGET_FIELD',
      'BOT_MAX_TOKENS_FIELD',
    ]) {
      if (cfg.env[key]) env[key] = cfg.env[key];
    }
    const ts = import.meta.url.endsWith('.ts');
    const workerPath = fileURLToPath(new URL(ts ? './worker.ts' : './worker.js', import.meta.url));
    const child = fork(workerPath, [], {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: ts ? ['--import', import.meta.resolve('tsx')] : [],
    });
    const request: WorkerJob = {
      cwd,
      home,
      patch,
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
