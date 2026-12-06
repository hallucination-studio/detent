import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import type { DetentRepository } from '../db/repository.js';
import type { GitLabClient } from '../gitlab/client.js';
import { redactGitUrl } from '../gitlab/client.js';
import type { IssueSessionRow, SessionWorktreeRow } from '../types.js';
import { hubPermissions } from './hub-permissions.js';
import { projectDirectory } from './contained-path.js';

const checkpointLimit = 0xffffff;
class GitOutputLimit extends Error {}
const localBranchHeader = 'Detent-Local-Branch\n';

export interface TurnSandbox {
  leaseOwner?: string | null;
  rootDir: string;
  agentHome: string;
  workspaceRoot: string;
  // Seatbelt grants writes to physical worktrees outside its read-only SDK cwd.
  worktreeRoot?: string;
  scratchDirectory?: string;
  mrMergeParent?: string;
  hubPermissions?: ReturnType<typeof hubPermissions>;
}
export type WorkspaceGitLab = Pick<
  GitLabClient,
  | 'getProject'
  | 'buildAuthenticatedCloneUrl'
  | 'listProjects'
  | 'createMergeRequest'
  | 'listPipelines'
  | 'getPipelineJobs'
  | 'getJobTrace'
> & Partial<Pick<GitLabClient, 'getIssue' | 'listIssueNotes' | 'getBranch' | 'updateMergeRequest' | 'hasApprovalPermission' | 'getBotIdentity' | 'getMergeRequest' | 'listMergeRequestDiffs' | 'mergeMergeRequest' | 'listPipelinesBySha' | 'createIssueNote' | 'listMergeRequestDiscussions' | 'createMergeRequestDiscussionNote' | 'getRepositoryFile' | 'getTag' | 'getRelease' | 'findOrCreateRoleIssue'>>;

export function git(args: string[], cwd: string, home: string, input = '', auth?: URL, signal?: AbortSignal): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Detent',
    GIT_AUTHOR_EMAIL: 'detent@localhost',
    GIT_COMMITTER_NAME: 'Detent',
    GIT_COMMITTER_EMAIL: 'detent@localhost',
  };
  if (auth?.password) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.' + auth.origin + '/.extraHeader';
    env.GIT_CONFIG_VALUE_0 =
      'Authorization: Basic ' + Buffer.from('oauth2:' + decodeURIComponent(auth.password)).toString('base64');
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const child = spawn(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'http.followRedirects=false',
        ...args,
      ],
      { cwd, env, stdio: 'pipe', detached: true },
    );
    const chunks: Buffer[] = [];
    let size = 0,
      stderr = '',
      aborted: unknown;
    const stop = (reason: unknown) => {
      if (aborted !== undefined) return;
      aborted = reason;
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL'); }
      }
    };
    const onAbort = () => stop(signal!.reason ?? Error('git aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > checkpointLimit) stop(new GitOutputLimit('git output exceeded limit'));
      else chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2048);
    });
    child.on('error', error => {
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (aborted !== undefined) reject(aborted);
      else if (code === 0) resolve(Buffer.concat(chunks).toString());
      else reject(Object.assign(Error('git ' + args[0] + ' failed: ' + redactGitUrl(stderr)), { exitCode: code }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
export class EphemeralSandbox {
  constructor(
    readonly config: AppConfig,
    readonly repo: DetentRepository,
    readonly gitlab: WorkspaceGitLab,
    readonly signal?: AbortSignal,
    readonly canReadProject: (project: number) => Promise<boolean> = async () => true,
  ) {}
  async requireProjectRead(id: number) {
    if (!await this.canReadProject(id)) throw Error('读取目标项目需要 Reporter 权限');
  }
  private pending: Promise<unknown> = Promise.resolve();
  serialize<T>(operation: () => Promise<T>) {
    const next = this.pending.then(operation);
    // The queue waits for settlement. The caller receives the original result or rejection.
    this.pending = Promise.allSettled([next]);
    return next;
  }
  local(s: TurnSandbox, cwd: string, args: string[], input = '') {
    return git(args, cwd, s.agentHome, input, undefined, this.signal);
  }
  projectDir = projectDirectory;
  remote(s: TurnSandbox, cwd: string, url: string, args: string[], signal?: AbortSignal) {
    const auth = new URL(this.gitlab.buildAuthenticatedCloneUrl(url));
    return git(args, cwd, s.agentHome, '', auth, signal ?? this.signal);
  }
  async clone(s: TurnSandbox, url: string, branch: string, dir: string, signal?: AbortSignal) {
    await this.local(s, s.workspaceRoot, ['check-ref-format', '--branch', branch]);
    await this.remote(s, s.workspaceRoot, url, [
      'clone',
      '--depth=1',
      '--single-branch',
      '--branch',
      branch,
      '--',
      url,
      dir,
    ], signal);
  }
  async ensureMrWorktree(s: TurnSandbox, sessionId: string, mr: { sourceProjectId: number; sourceBranch: string; targetBranch: string }) {
    return this.checkout(s, sessionId, mr.sourceProjectId, mr.sourceBranch, mr.targetBranch, true);
  }
  async checkout(s: TurnSandbox, sessionId: string, project: string | number, branch: string, baseBranch: string | undefined, existingOnly: boolean) {
    const p = await this.gitlab.getProject(project);
    await this.requireProjectRead(p.id);
    const base = baseBranch ?? p.default_branch;
    const existing = await this.repo.findWorktree(sessionId, p.id, branch);
    for (const b of [branch, base])
      await this.local(s, s.workspaceRoot, ['check-ref-format', '--branch', b]);
    const url = p.http_url_to_repo;
    const exists = (existingOnly || !existing) && (
      await this.remote(s, s.workspaceRoot, url, ['ls-remote', '--heads', '--', url, 'refs/heads/' + branch])
    ).trim();
    if (!exists && existingOnly)
      throw Error(`当前为只读/方案阶段，仅允许检出现有远端分支（如 ${base}）阅读代码；创建新特性分支请先提交方案并等待审批。`);
    if (existing) {
      if (existing.status === 'ARCHIVED') {
        await this.restoreTree(s, existing);
        const { id, createdAt, updatedAt, ...fields } = existing;
        return this.repo.upsertWorktree({ ...fields, baseBranch: base, status: 'ACTIVE' }, s.leaseOwner ?? null);
      }
      return existing;
    }
    const directoryName =
      (p.path_with_namespace.split('/').pop() + '__' + branch).replace(/[^\w.-]/g, '-').slice(0, 96) +
      '-' +
      createHash('sha256')
        .update(p.id + '/' + branch)
        .digest('hex')
        .slice(0, 12);
    const dir = await this.projectDir(s, directoryName, false);
    await fs.mkdir(dir); // Never remove an existing directory on a failed clone.
    try {
      await this.clone(s, url, exists ? branch : base, dir);
      if (!exists) {
        await this.local(s, dir, ['switch', '-c', branch]);
        await this.local(s, dir, ['update-ref', 'refs/remotes/origin/' + branch, 'HEAD']);
      }
      return await this.repo.upsertWorktree({
        sessionId,
        targetProjectId: p.id,
        targetProjectPath: p.path_with_namespace,
        repoHttpUrl: url,
        directoryName,
        branchName: branch,
        baseBranch: base,
        lastCommitSha: (await this.local(s, dir, ['rev-parse', 'HEAD'])).trim(),
        uncommittedDiff: exists ? null : localBranchHeader,
        status: 'ACTIVE',
      }, s.leaseOwner ?? null);
    } catch (error) {
      await fs.rm(dir, { recursive: true, force: true });
      throw error;
    }
  }
  async turnPaths(): Promise<TurnSandbox> {
    await fs.mkdir(this.config.ephemeralRoot, { recursive: true });
    const rootDir = path.join(await fs.realpath(this.config.ephemeralRoot), 'turn-' + randomUUID());
    return {
      rootDir,
      agentHome: path.join(rootDir, 'home'),
      workspaceRoot: path.join(rootDir, 'workspace'),
    };
  }
  async prepareTurnSandbox(session: IssueSessionRow, paths?: TurnSandbox, restoreWorktrees = true): Promise<TurnSandbox> {
    const s = paths ?? await this.turnPaths();
    s.leaseOwner = session.lockedByPod;
    await fs.mkdir(s.rootDir, { mode: 0o700 });
    try {
      await fs.mkdir(path.join(s.agentHome, '.agent', 'plans'), { recursive: true, mode: 0o700 });
      await fs.mkdir(s.workspaceRoot, { recursive: true });
      const projects = path.join(s.workspaceRoot, 'projects');
      if (process.platform === 'darwin') {
        s.worktreeRoot = path.join(s.rootDir, 'worktrees');
        await fs.mkdir(s.worktreeRoot);
        await fs.symlink(s.worktreeRoot, projects);
        // The SDK requires a short canonical path to keep its temporary files private to the turn.
        s.scratchDirectory = await fs.realpath(await fs.mkdtemp('/tmp/dt-'));
      } else {
        await fs.mkdir(projects);
        s.scratchDirectory = path.join(s.rootDir, 'tmp');
        await fs.mkdir(s.scratchDirectory, { mode: 0o700 });
      }
      const trees = restoreWorktrees ? await this.repo.listActiveWorktrees(session.id) : [];
      const hydration = trees.map(tree => this.restoreTree(s, tree));
      hydration.push(this.copyHub(s, session.hubProjectId));
      // Join every clone before cleanup, including when a sibling clone has failed.
      const results = await Promise.allSettled(hydration);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      return s;
    } catch (error) {
      await this.destroy(s);
      throw error;
    }
  }
  private async copyHub(s: TurnSandbox, project: number) {
    const hub = await this.gitlab.getProject(project);
    if (!hub) throw Error('无法读取 Hub 权限配置');
    const dir = path.join(s.rootDir, 'hub');
    await this.clone(s, hub.http_url_to_repo, this.config.gitlabHubDefaultBranch, dir);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const claude = entries.find(entry => entry.name === '.claude');
    if (claude && !claude.isDirectory()) throw Error('Invalid Hub .claude directory');
    const native = claude ? await fs.readdir(path.join(dir, '.claude'), { withFileTypes: true }) : [];
    const policy = native.find(entry => entry.name === 'settings.json');
    if (policy) {
      if (!policy.isFile()) throw Error('Invalid Hub .claude/settings.json file');
      s.hubPermissions = hubPermissions(await fs.readFile(path.join(dir, '.claude', policy.name), 'utf8'));
    }
    const copy = (source: string, target = source) => fs.cp(path.join(dir, source), path.join(s.workspaceRoot, target), {
      recursive: true, filter: async file => !(await fs.lstat(file)).isSymbolicLink(),
    });
    const instructions = ['AGENTS.md', 'AGENT.md'].find(name => entries.some(entry => entry.name === name && entry.isFile()));
    if (instructions) {
      await copy(instructions, 'AGENTS.md');
      await fs.symlink('AGENTS.md', path.join(s.workspaceRoot, 'CLAUDE.md'));
    }
    if (entries.some(entry => entry.name === 'skills' && entry.isDirectory())) {
      await copy('skills');
      await fs.mkdir(path.join(s.workspaceRoot, '.claude'), { recursive: true });
      await fs.symlink('../skills', path.join(s.workspaceRoot, '.claude/skills'));
    }
    if (native.some(entry => entry.name === 'agents' && entry.isDirectory())) await copy('.claude/agents');
    await fs.rm(dir, { recursive: true, force: true });
  }
  async restoreTree(s: TurnSandbox, t: SessionWorktreeRow) {
    await this.requireProjectRead(t.targetProjectId);
    const target = await this.projectDir(s, t.directoryName, false);
    // A feature branch is local until the first approved push.
    const localOnly = t.uncommittedDiff?.startsWith(localBranchHeader);
    await this.clone(s, t.repoHttpUrl, localOnly ? t.baseBranch : t.branchName, target);
    if (localOnly) {
      await this.local(s, target, ['switch', '-c', t.branchName]);
      await this.local(s, target, ['update-ref', 'refs/remotes/origin/' + t.branchName, 'HEAD']);
    }
    if (
      t.lastCommitSha &&
      t.lastCommitSha !== (await this.local(s, target, ['rev-parse', 'HEAD'])).trim() &&
      t.uncommittedDiff
    ) {
      await this.remote(s, target, t.repoHttpUrl, ['fetch', '--depth=1', t.repoHttpUrl, t.lastCommitSha]);
      await this.local(s, target, ['reset', '--hard', 'FETCH_HEAD']);
      await this.local(s, target, ['update-ref', 'refs/remotes/origin/' + t.branchName, 'FETCH_HEAD']);
    }
    if (t.uncommittedDiff) {
      // A patch preserves the files. A suspended MR merge also needs its second parent.
      const header = /^Detent-Merge-Parent: ([a-f0-9]{40,64})\n/.exec(t.uncommittedDiff);
      let patch = t.uncommittedDiff.slice(localOnly ? localBranchHeader.length : header?.[0].length ?? 0);
      const chunks = /^Detent-Chunked (\d+) (\d+)\n$/.exec(patch);
      const bundle = path.join(target, '.git', 'detent-checkpoint.bundle');
      const diff = path.join(target, '.git', 'detent-checkpoint.patch');
      if (chunks) {
        const restore = async (part: 'bundle' | 'patch', filename: string, size: number) => {
          if (!Number.isSafeInteger(size)) throw Error('Invalid checkpoint size');
          const file = await fs.open(filename, 'w', 0o600);
          try {
            let written = 0;
            for (let seq = 0; written < size; seq++) {
              const data = await this.repo.getWorktreeChunk(t.id, part, seq);
              if (!data?.length || data.length > size - written) throw Error('Incomplete worktree checkpoint');
              await file.writeFile(data);
              written += data.length;
            }
          } finally { await file.close(); }
        };
        await restore('bundle', bundle, Number(chunks[1]));
        await restore('patch', diff, Number(chunks[2]));
        patch = '';
      }
      const inlineBundle = patch.startsWith('Detent-Git-Bundle ');
      if (inlineBundle) {
        const end = patch.indexOf('\n');
        if (end < 0) throw Error('Invalid Git bundle checkpoint');
        await fs.writeFile(bundle, Buffer.from(patch.slice('Detent-Git-Bundle '.length, end), 'base64'));
        patch = patch.slice(end + 1);
      }
      if (inlineBundle || (chunks && Number(chunks[1]) > 0)) {
        // A merge can depend on an ancestor older than the freshly cloned tip.
        try { await this.local(s, target, ['bundle', 'verify', bundle]); }
        catch (error) {
          if (!(error instanceof Error && error.message.includes('lacks these prerequisite commits'))) throw error;
          await this.remote(s, target, t.repoHttpUrl, ['fetch', '--no-tags', '--unshallow', '--', t.repoHttpUrl, t.lastCommitSha!]);
        }
        await this.local(s, target, ['fetch', '--no-tags', '--', bundle, 'HEAD']);
        await this.local(s, target, ['reset', '--hard', 'FETCH_HEAD']);
      }
      if (chunks && Number(chunks[2]) > 0) await this.local(s, target, ['apply', '--whitespace=nowarn', '--', diff]);
      if (patch) await this.local(s, target, ['apply', '--whitespace=nowarn', '-'], patch);
      if (header) {
        const project = await this.gitlab.getProject(t.targetProjectId);
        await this.remote(s, target, project.http_url_to_repo, ['fetch', '--no-tags', '--', project.http_url_to_repo, header[1]]);
        await fs.writeFile(path.join(target, '.git', 'MERGE_HEAD'), header[1] + '\n');
        s.mrMergeParent = header[1];
      }
    }
  }
  async checkpointTree(s: TurnSandbox, t: SessionWorktreeRow) {
    const dir = await this.projectDir(s, t.directoryName);
    const deadline = AbortSignal.timeout(60000);
    const local = (args: string[], input = '') => git(args, dir, s.agentHome, input, undefined, deadline);
    // Keep unpublished commits (including authors and merge parents) across cold approvals.
    const base = (await local(['rev-parse', 'refs/remotes/origin/' + t.branchName])).trim();
    const head = (await local(['rev-parse', 'HEAD'])).trim();
    let header = t.uncommittedDiff?.startsWith(localBranchHeader) ? localBranchHeader : '';
    let patchBase = base;
    if (s.mrMergeParent) header = 'Detent-Merge-Parent: ' + s.mrMergeParent + '\n';
    const temp = await fs.mkdtemp(path.join(s.rootDir, 'checkpoint-'));
    try {
      const bundleFile = path.join(temp, 'commits.bundle');
      const diffFile = path.join(temp, 'changes.patch');
      let bundleSize = 0;
      if (!s.mrMergeParent && head !== base) {
        const upstream = await local(['for-each-ref', '--format=%(upstream)', 'refs/heads/' + t.branchName]);
        if (!upstream.trim()) header = localBranchHeader;
        await local(['bundle', 'create', bundleFile, 'HEAD', '^' + base]);
        bundleSize = (await fs.stat(bundleFile)).size;
        patchBase = head;
      }
      // Intent-to-add includes untracked files without modifying the unresolved merge entries.
      const untracked = await local(['ls-files', '--others', '--exclude-standard', '-z']);
      if (untracked) await local(['--literal-pathspecs','add','-N','--pathspec-from-file=-','--pathspec-file-nul'], untracked);
      await local(['diff','--binary','--no-ext-diff','--no-textconv','--output=' + diffFile,patchBase,'--','.']);
      const diffSize = (await fs.stat(diffFile)).size;
      const smallPatch = bundleSize * 2 + diffSize < 1024 * 1024 ? await fs.readFile(diffFile) : null;
      if (smallPatch && isUtf8(smallPatch)) {
        if (bundleSize) header += 'Detent-Git-Bundle ' + await fs.readFile(bundleFile, 'base64') + '\n';
        const inline = header + smallPatch.toString('utf8');
        await this.repo.updateWorktreeCheckpoint(t.id, base, inline || null, s.leaseOwner ?? null);
      } else {
        async function* chunks() {
          for (const [part, file, size] of [['bundle', bundleFile, bundleSize], ['patch', diffFile, diffSize]] as const) {
            if (size) for await (const content of createReadStream(file, { highWaterMark: 512 * 1024 }))
              yield { part, content: content as Buffer };
          }
        }
        const manifest = header + 'Detent-Chunked ' + bundleSize + ' ' + diffSize + '\n';
        await this.repo.updateWorktreeCheckpoint(t.id, base, manifest, s.leaseOwner ?? null, chunks());
      }
    } finally { await fs.rm(temp, { recursive: true, force: true }); }
  }
  checkpoint(s: TurnSandbox, id: string) {
    return this.serialize(async () => {
      const errors: unknown[] = [];
      for (const t of await this.repo.listActiveWorktrees(id)) {
        try { await this.checkpointTree(s, t); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, errors.map(String).join('\n'));
    });
  }
  async destroy(s: TurnSandbox) {
    const roots = [s.rootDir];
    if (process.platform === 'darwin' && s.scratchDirectory) roots.push(s.scratchDirectory);
    await Promise.all(roots.map(dir => fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })));
  }
  async checkpointAndDestroySandbox(s: TurnSandbox, id: string) {
    try {
      await this.checkpoint(s, id);
    } finally {
      await this.destroy(s);
    }
  }
}
