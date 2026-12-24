import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, readdirSync } from 'node:fs';
import { mkdir, readdir, realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { isPermittedServiceOrigin, bounded, observation, type Limits } from './types.ts';
import { z } from 'zod';
import { EMPTY_REPO_REVISION } from '../contracts.ts';

const execute = promisify(execFile);
const gitFlags = ['--no-optional-locks', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false'];

function gitOptions(cwd: string, timeout = 15000, maxBuffer = 1024 * 1024, protocol = 'file',
  token?: string, authHeader?: string) {
  return { cwd, timeout, maxBuffer, encoding: 'utf8' as const,
    env: { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: protocol,
      ...(token && { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader',
        GIT_CONFIG_VALUE_0: authHeader ?? 'Authorization: Basic ' + Buffer.from('oauth2:' + token).toString('base64') }) } };
}

export function git(cwd: string, args: string[], timeout?: number, maxBuffer?: number,
  protocol?: string, token?: string, authHeader?: string) {
  return execFileSync('git', [...gitFlags, ...args],
    { ...gitOptions(cwd, timeout, maxBuffer, protocol, token, authHeader), stdio: 'pipe' });
}

export async function gitAsync(cwd: string, args: string[], timeout?: number, maxBuffer?: number,
  protocol?: string, token?: string, authHeader?: string) {
  const { stdout } = await execute('git', [...gitFlags, ...args],
    gitOptions(cwd, timeout, maxBuffer, protocol, token, authHeader));
  return stdout;
}

export function resolveRepoRevision(repo: string, ref = 'HEAD', timeout?: number) {
  const sha = resolveRef(repo, ref, timeout);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw Error('INVALID_REVISION');
  return sha;
}

function tryResolveRepoRevision(repo: string, ref = 'HEAD', timeout?: number): string | undefined {
  try { return resolveRepoRevision(repo, ref, timeout); }
  catch (error) {
    git(repo, ['rev-parse', '--git-dir'], timeout);
    if (ref !== 'HEAD' && (!refName.safeParse(ref).success || commit.safeParse(ref).success)) throw error;
    git(repo, ['symbolic-ref', 'HEAD'], timeout);
    if (git(repo, ['rev-list', '-n', '1', '--all'], timeout).trim()) throw error;
    git(repo, ['fsck', '--connectivity-only', '--no-dangling'], timeout);
    return undefined;
  }
}

type MirrorOptions = { remoteUrl?: string; readToken?: string; authHeader?: string; timeoutMs?: number };

function mirrorUrl(remoteUrl: string, readToken?: string, authHeader?: string) {
  const url = URL.parse(remoteUrl);
  if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'file:' && !url.host || isPermittedServiceOrigin(remoteUrl)) ||
      /[\r\n\0]/.test((readToken ?? '') + (authHeader ?? ''))) throw Error('INVALID_MIRROR');
  return url;
}

const mirrorConfig = ['-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'core.askPass=/bin/false'];

const fetchRefs = (url: URL) => ['fetch', '-q', '--prune', '--no-tags', '--no-write-fetch-head',
  '--no-recurse-submodules', '--', url.href, '+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*'];

function mirrorCommands(repo: string, url: URL, { readToken, authHeader, timeoutMs }: MirrorOptions) {
  mkdirSync(repo, { recursive: true, mode: 0o700 });
  const run = (args: string[]) => git(repo, [...mirrorConfig, ...args], timeoutMs, 16 << 20,
    url.protocol.slice(0, -1), url.protocol === 'file:' ? undefined : readToken, authHeader);
  const refs = () => run(['ls-remote', '--', url.href]).trim();
  if (!readdirSync(repo).length) {
    // A fresh mirror must use the remote's object format. Defer init until the first advertised ref.
    const advertised = run(['ls-remote', '--', url.href, 'HEAD']).trim() || refs();
    if (!advertised) return;
    const format = /^[a-f0-9]{64}\t/.test(advertised) ? 'sha256' : 'sha1';
    git(repo, ['init', '-q', '--bare', '--template=', '--object-format=' + format], timeoutMs);
  }
  return { run, refs };
}

export function syncRepoRefs(repo: string, options: MirrorOptions = {}): void {
  const { remoteUrl, readToken, authHeader } = options;
  if (!remoteUrl) return;
  const url = mirrorUrl(remoteUrl, readToken, authHeader);
  try {
    mirrorCommands(repo, url, options)?.run(fetchRefs(url));
  } catch { throw Error('MIRROR_SYNC_FAILED'); }
}

type RevisionOptions = MirrorOptions & { ref?: string; includeRefs?: boolean; allowEmpty?: boolean };

export function syncRepoMirror(repo: string, options: RevisionOptions = {}) {
  const { ref = 'HEAD', remoteUrl, readToken, authHeader, timeoutMs } = options;
  if (!remoteUrl) return options.allowEmpty ? tryResolveRepoRevision(repo, ref, timeoutMs) ?? EMPTY_REPO_REVISION
    : resolveRepoRevision(repo, ref, timeoutMs);
  const url = mirrorUrl(remoteUrl, readToken, authHeader);
  if (!/^[\w][\w./-]*$/.test(ref)) throw Error('INVALID_MIRROR');
  const dest = ref === 'HEAD' || ref.startsWith('refs/') ? ref : 'refs/heads/' + ref;
  const tmp = 'refs/detent-fetch/' + randomUUID();
  try {
    const remote = mirrorCommands(repo, url, options);
    if (dest !== 'HEAD') git(repo, ['check-ref-format', dest], timeoutMs);
    const allowEmpty = options.allowEmpty && !commit.safeParse(ref).success;
    if (!remote) {
      if (allowEmpty) return EMPTY_REPO_REVISION;
      throw Error('MIRROR_SYNC_FAILED');
    }
    try {
      remote.run(['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--', url.href, ref + ':' + tmp]);
    } catch (error) {
      if (!allowEmpty || remote.refs()) throw error;
      git(repo, ['rev-parse', '--git-dir'], timeoutMs);
      return EMPTY_REPO_REVISION;
    }
    const sha = resolveRepoRevision(repo, tmp, timeoutMs);
    git(repo, ['update-ref', dest, sha], timeoutMs);
    git(repo, ['update-ref', '-d', tmp, sha], timeoutMs);
    if (options.includeRefs) {
      try { syncRepoRefs(repo, { remoteUrl, readToken, authHeader, timeoutMs }); }
      catch { console.warn('MIRROR_REFS_REFRESH_FAILED'); }
    }
    return sha;
  } catch { throw Error('MIRROR_SYNC_FAILED'); }
}

// Serialize initialization and ref updates across Labs, even through aliases of the same directory.
const mirrorQueues = new Map<string, Promise<unknown>>();

async function withMirror<T>(repo: string, task: (dir: string) => Promise<T>): Promise<T> {
  const dir = await realpath(repo);
  const previous = mirrorQueues.get(dir) ?? Promise.resolve();
  const run = () => task(dir);
  const current = previous.then(run, run);
  mirrorQueues.set(dir, current);
  try { return await current; }
  finally { if (mirrorQueues.get(dir) === current) mirrorQueues.delete(dir); }
}

async function mirrorCommandsAsync(repo: string, url: URL, { readToken, authHeader, timeoutMs }: MirrorOptions) {
  const run = (args: string[]) => gitAsync(repo, [...mirrorConfig, ...args], timeoutMs, 16 << 20,
    url.protocol.slice(0, -1), url.protocol === 'file:' ? undefined : readToken, authHeader);
  const refs = async () => (await run(['ls-remote', '--', url.href])).trim();
  if (!(await readdir(repo)).length) {
    const advertised = (await run(['ls-remote', '--', url.href, 'HEAD'])).trim() || await refs();
    if (!advertised) return;
    const format = /^[a-f0-9]{64}\t/.test(advertised) ? 'sha256' : 'sha1';
    await gitAsync(repo, ['init', '-q', '--bare', '--template=', '--object-format=' + format], timeoutMs);
  }
  return { run, refs };
}

export async function syncRepoRefsAsync(repo: string, options: MirrorOptions = {}) {
  if (!options.remoteUrl) return;
  const url = mirrorUrl(options.remoteUrl, options.readToken, options.authHeader);
  try {
    await mkdir(repo, { recursive: true, mode: 0o700 });
    await withMirror(repo, async dir => {
      const remote = await mirrorCommandsAsync(dir, url, options);
      await remote?.run(fetchRefs(url));
    });
  } catch { throw Error('MIRROR_SYNC_FAILED'); }
}

export async function resolveRepoRevisionAsync(repo: string, ref = 'HEAD', timeout?: number) {
  const sha = (await gitAsync(repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], timeout)).trim();
  if (!commit.safeParse(sha).success) throw Error('INVALID_REVISION');
  return sha;
}

export async function syncRepoMirrorAsync(repo: string, options: RevisionOptions = {}) {
  const { ref = 'HEAD', remoteUrl, readToken, authHeader, timeoutMs } = options;
  const allowEmpty = options.allowEmpty && !commit.safeParse(ref).success;
  if (!remoteUrl) return withMirror(repo, async dir => {
    try { return await resolveRepoRevisionAsync(dir, ref, timeoutMs); }
    catch (error) {
      if (!allowEmpty || ref !== 'HEAD' && !refName.safeParse(ref).success) throw error;
      await gitAsync(dir, ['rev-parse', '--git-dir'], timeoutMs);
      await gitAsync(dir, ['symbolic-ref', 'HEAD'], timeoutMs);
      if ((await gitAsync(dir, ['rev-list', '-n', '1', '--all'], timeoutMs)).trim()) throw error;
      await gitAsync(dir, ['fsck', '--connectivity-only', '--no-dangling'], timeoutMs);
      return EMPTY_REPO_REVISION;
    }
  });
  const url = mirrorUrl(remoteUrl, readToken, authHeader);
  if (!/^[\w][\w./-]*$/.test(ref)) throw Error('INVALID_MIRROR');
  const dest = ref === 'HEAD' || ref.startsWith('refs/') ? ref : 'refs/heads/' + ref;
  try {
    await mkdir(repo, { recursive: true, mode: 0o700 });
    return await withMirror(repo, async dir => {
      const remote = await mirrorCommandsAsync(dir, url, options);
      if (dest !== 'HEAD') await gitAsync(dir, ['check-ref-format', dest], timeoutMs);
      if (!remote) {
        if (allowEmpty) return EMPTY_REPO_REVISION;
        throw Error('MIRROR_SYNC_FAILED');
      }
      const tmp = 'refs/detent-fetch/' + randomUUID();
      try {
        await remote.run(['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--', url.href, ref + ':' + tmp]);
      } catch (error) {
        if (!allowEmpty || await remote.refs()) throw error;
        await gitAsync(dir, ['rev-parse', '--git-dir'], timeoutMs);
        return EMPTY_REPO_REVISION;
      }
      const sha = await resolveRepoRevisionAsync(dir, tmp, timeoutMs);
      await gitAsync(dir, ['update-ref', dest, sha], timeoutMs);
      await gitAsync(dir, ['update-ref', '-d', tmp, sha], timeoutMs);
      if (options.includeRefs) {
        // Already inside the mirror queue. Re-entering syncRepoRefsAsync would deadlock.
        try { await remote.run(fetchRefs(url)); }
        catch { console.warn('MIRROR_REFS_REFRESH_FAILED'); }
      }
      return sha;
    });
  } catch { throw Error('MIRROR_SYNC_FAILED'); }
}

function resolveRef(repo: string, ref: string, timeout?: number) {
  const sha = git(repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], timeout).trim();
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw Error('INVALID_REF');
  return sha;
}

const listSnapshotRefs = ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin', 'refs/heads', 'refs/tags'];

function snapshotRefspecs(refs: string) {
  const byDestination = new Map<string, string>();
  for (const ref of refs.split('\n')) {
    const match = /^refs\/(remotes\/origin|heads|tags)\/(\S+)$/.exec(ref);
    if (!match || match[2] === 'HEAD' || ref.includes('..')) continue;
    const [, namespace, name] = match;
    const dest = namespace === 'tags' ? ref : 'refs/remotes/origin/' + name;
    // A fresh remote-tracking branch takes precedence over a pinned local branch.
    if (byDestination.has(dest)) {
      if (namespace === 'heads') continue;
    } else if (byDestination.size >= 200) continue;
    byDestination.set(dest, ref);
  }
  return Array.from(byDestination, ([dest, ref]) => ref + ':' + dest);
}

export function materializeReadOnlySnapshot(sourceRepo: string, targetWorkspace: string, ref = 'HEAD',
  options?: { includeRefs?: boolean }) {
  const source = realpathSync(sourceRepo);
  const target = realpathSync(targetWorkspace);
  if (target.startsWith(source + '/') || target === source || readdirSync(target).length) throw Error('INVALID_WORKSPACE');
  const sha = resolveRef(source, ref);
  git(target, ['init', '-q', '--template=', ...(sha.length === 64 ? ['--object-format=sha256'] : [])]);
  const url = pathToFileURL(source).href;
  const fetch = ['fetch', '-q', '--no-tags', '--no-write-fetch-head'];
  if (options?.includeRefs) {
    try { git(target, [...fetch, '--depth=50', url, sha]); }
    catch { git(target, [...fetch, '--depth=1', url, sha]); }
    try {
      const refspecs = snapshotRefspecs(git(source, listSnapshotRefs));
      if (refspecs.length) git(target, [...fetch, '--depth=50', url, ...refspecs]);
    } catch { console.warn('SNAPSHOT_REFS_FETCH_FAILED'); }
  } else {
    git(target, [...fetch, '--depth=1', url, sha]);
  }
  git(target, ['checkout', '-q', '--detach', sha]);
  git(target, ['remote', 'add', 'origin', 'DISABLED']);
  git(target, ['remote', 'set-url', '--push', 'origin', 'DISABLED']);
  return sha;
}

export async function materializeReadOnlySnapshotAsync(sourceRepo: string, targetWorkspace: string, ref = 'HEAD',
  options?: { includeRefs?: boolean }) {
  const source = await realpath(sourceRepo);
  const target = await realpath(targetWorkspace);
  if (target.startsWith(source + '/') || target === source || (await readdir(target)).length) throw Error('INVALID_WORKSPACE');
  const sha = await resolveRepoRevisionAsync(source, ref);
  await gitAsync(target, ['init', '-q', '--template=', ...(sha.length === 64 ? ['--object-format=sha256'] : [])]);
  const url = pathToFileURL(source).href;
  const fetch = ['fetch', '-q', '--no-tags', '--no-write-fetch-head'];
  if (options?.includeRefs) {
    try { await gitAsync(target, [...fetch, '--depth=50', url, sha]); }
    catch { await gitAsync(target, [...fetch, '--depth=1', url, sha]); }
    try {
      const refspecs = snapshotRefspecs(await gitAsync(source, listSnapshotRefs));
      if (refspecs.length) await gitAsync(target, [...fetch, '--depth=50', url, ...refspecs]);
    } catch { console.warn('SNAPSHOT_REFS_FETCH_FAILED'); }
  } else {
    await gitAsync(target, [...fetch, '--depth=1', url, sha]);
  }
  await gitAsync(target, ['checkout', '-q', '--detach', sha]);
  await gitAsync(target, ['remote', 'add', 'origin', 'DISABLED']);
  await gitAsync(target, ['remote', 'set-url', '--push', 'origin', 'DISABLED']);
  return sha;
}

function inspectGit(repo: string, op: 'status' | 'tree' | 'file' | 'log' | 'diff', path: string, limits: Limits, ref = 'HEAD') {
  try {
    const sha = resolveRef(repo, ref, limits.timeoutMs);
    if (op === 'file' && (!path || path.startsWith('/') || path.split('/').includes('..'))) throw Error('INVALID_PATH');
    const args = {
      status: ['show', '-s', '--format=%H %cI %s', sha],
      tree: ['ls-tree', '-r', '--name-only', sha],
      file: ['cat-file', 'blob', sha + ':' + path],
      log: ['log', '--format=%h %cI %s', '-n', String(limits.maxRows), sha],
      diff: ['show', '--format=', '--no-ext-diff', '--no-textconv', sha, '--'],
    }[op];
    const raw = git(repo, args, limits.timeoutMs, limits.maxBytes * 4);
    return observation('git', sha.slice(0, 12), 'ok', op, bounded(raw, limits));
  } catch { return observation('git', op, 'unavailable', '无法在限额内取得版本或内容'); }
}

const commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export function isValidRepoPath(path: string): boolean {
  return !!path && path.isWellFormed() && !/[\\\u0000-\u001f\u007f]/.test(path) &&
    path.split('/').every(part => !!part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}
export const refName = z.string().regex(/^[a-zA-Z0-9._/-]{1,120}$/).refine(value =>
  value !== 'HEAD' && !value.startsWith('-') && !value.includes('..') && !value.endsWith('.') &&
  value.split('/').every(part => !!part && !part.startsWith('.') && !part.endsWith('.lock')));
const branch = z.strictObject({
  base: refName,
  paths: z.array(z.union([z.enum(['*', '**']), z.string().regex(/^[\w.-]+(?:\/[\w.-]+)*(?:\/|\/\*\*)?$/)
    .refine(rule => isValidRepoPath(rule.replace(/\/(?:\*\*)?$/, '')))])).nonempty(),
  allowedBranchPrefixes: z.array(z.string().regex(/^[a-zA-Z0-9._/-]{1,40}$/)).optional(),
});
export function allowsPath(rules: string[], path: string) {
  if (!isValidRepoPath(path)) return false;
  if (rules.includes('*') || rules.includes('**')) return true;
  return rules.includes(path) || rules.some(rule => {
    const prefix = rule.endsWith('/**') ? rule.slice(0, -2) : rule.endsWith('/') ? rule : '';
    // Directory grants include ordinary dotfiles; isValidRepoPath always hard-blocks .git, .., and traversal.
    return prefix.length > 0 && path.startsWith(prefix);
  });
}
export function sanitizeMrText(raw: string, multiline = false): string {
  const cleaned = raw.replaceAll('\0', '')
    .replace(/\r\n?/g, multiline ? '\n' : ' ')
    .replace(/[\u0001-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replaceAll('<!--', '＜!--').replaceAll('-->', '--＞')
    .replace(/</g, '＜').replace(/@/g, '＠')
    .replace(/!\s*\[/g, '！[').replace(/(?:https?|ftp|file|javascript|data|vbscript):[^\s)<>]*/gi, '[链接已移除]');
  return multiline
    ? cleaned.replace(/^([ \t>\\]*(?:(?:[-*+]|\d+[.)])\s+)?)(\/)/gm, '$1&#47;')
      .replace(/^(\s*)(detent-(?:effect|request|fence):)/gim, '$1\u200b$2')
    : cleaned.replace(/\n+/g, ' ').replace(/^\s*\//, '&#47;').trim();
}
