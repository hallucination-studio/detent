import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isPermittedServiceOrigin, bounded, observation, type Limits } from './types.ts';
import { z } from 'zod';
import { EMPTY_REPO_REVISION } from '../contracts.ts';

export function git(cwd: string, args: string[], timeout = 15000, maxBuffer = 1024 * 1024,
  protocol = 'file', token?: string, authHeader?: string) {
  return execFileSync('git', ['--no-optional-locks', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', ...args], { cwd, timeout, maxBuffer, encoding: 'utf8', stdio: 'pipe',
    env: { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: protocol,
      ...(token && { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader',
        GIT_CONFIG_VALUE_0: authHeader ?? 'Authorization: Basic ' + Buffer.from('oauth2:' + token).toString('base64') }) } });
}

export { EMPTY_REPO_REVISION };

export function resolveRepoRevision(repo: string, ref = 'HEAD', timeout?: number) {
  const sha = resolveRef(repo, ref, timeout);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw Error('INVALID_REVISION');
  return sha;
}

export function tryResolveRepoRevision(repo: string, ref = 'HEAD', timeout?: number): string | undefined {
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
    mirrorCommands(repo, url, options)?.run(['fetch', '-q', '--prune', '--no-tags', '--no-write-fetch-head',
      '--no-recurse-submodules', '--', url.href, '+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*']);
  } catch { throw Error('MIRROR_SYNC_FAILED'); }
}

export function syncRepoMirror(repo: string, options: MirrorOptions & { ref?: string; includeRefs?: boolean; allowEmpty?: boolean } = {}) {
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

function resolveRef(repo: string, ref: string, timeout?: number) {
  const sha = git(repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], timeout).trim();
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw Error('INVALID_REF');
  return sha;
}

function snapshotRefspecs(source: string) {
  const refs = git(source, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin', 'refs/heads', 'refs/tags']);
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
      const refspecs = snapshotRefspecs(source);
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

export function inspectGit(repo: string, op: 'status' | 'tree' | 'file' | 'log' | 'diff', path: string, limits: Limits, ref = 'HEAD') {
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

export const commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export function isValidRepoPath(path: string): boolean {
  return !!path && path.isWellFormed() && !/[\\\u0000-\u001f\u007f]/.test(path) &&
    path.split('/').every(part => !!part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}
export const refName = z.string().regex(/^[a-zA-Z0-9._/-]{1,120}$/).refine(value =>
  value !== 'HEAD' && !value.startsWith('-') && !value.includes('..') && !value.endsWith('.') &&
  value.split('/').every(part => !!part && !part.startsWith('.') && !part.endsWith('.lock')));
export const branch = z.strictObject({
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
