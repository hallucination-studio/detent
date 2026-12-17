import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { bounded, observation, type Limits } from './types.ts';
import { z } from 'zod';
import { digest } from '../seal.ts';
import type { Baseline, Plan } from './target.ts';

export function git(cwd: string, args: string[], timeout = 15000, maxBuffer = 1024 * 1024,
  protocol = 'file', token?: string) {
  return execFileSync('git', ['--no-optional-locks', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', ...args], { cwd, timeout, maxBuffer, encoding: 'utf8', stdio: 'pipe',
    env: { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: protocol,
      ...(token && { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: 'PRIVATE-TOKEN: ' + token }) } });
}

export function resolveRepoRevision(repo: string, ref = 'HEAD', timeout?: number) {
  const sha = resolveRef(repo, ref, timeout);
  if (sha.length !== 40) throw Error('INVALID_REVISION');
  return sha;
}

export function syncRepoMirror(repo: string, options: {
  remoteUrl?: string; ref?: string; readToken?: string; timeoutMs?: number;
} = {}) {
  const { ref = 'HEAD', remoteUrl, readToken, timeoutMs } = options;
  if (!remoteUrl) return resolveRepoRevision(repo, ref, timeoutMs);
  const url = URL.parse(remoteUrl);
  if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || url.protocol === 'file:' && !url.host ||
        url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)) ||
      /[\r\n\0]/.test(readToken ?? '') || !/^[\w][\w./-]*$/.test(ref)) throw Error('INVALID_MIRROR');
  const dest = ref === 'HEAD' || ref.startsWith('refs/') ? ref : 'refs/heads/' + ref;
  const tmp = 'refs/detent-fetch/' + randomUUID();
  try {
    mkdirSync(repo, { recursive: true, mode: 0o700 });
    if (!readdirSync(repo).length) git(repo, ['init', '-q', '--bare', '--template='], timeoutMs);
    if (dest !== 'HEAD') git(repo, ['check-ref-format', dest], timeoutMs);
    git(repo, ['-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'core.askPass=/bin/false',
      'fetch', '-q', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--', url.href, ref + ':' + tmp],
    timeoutMs, undefined, url.protocol.slice(0, -1), url.protocol === 'file:' ? undefined : readToken);
    const sha = resolveRepoRevision(repo, tmp, timeoutMs);
    git(repo, ['update-ref', dest, sha], timeoutMs);
    git(repo, ['update-ref', '-d', tmp, sha], timeoutMs);
    return sha;
  } catch { throw Error('MIRROR_SYNC_FAILED'); }
}

function resolveRef(repo: string, ref: string, timeout?: number) {
  const sha = git(repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], timeout).trim();
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw Error('INVALID_REF');
  return sha;
}

export function materializeReadOnlySnapshot(sourceRepo: string, targetWorkspace: string, ref = 'HEAD') {
  const source = realpathSync(sourceRepo);
  const target = realpathSync(targetWorkspace);
  if (target.startsWith(source + '/') || target === source || readdirSync(target).length) throw Error('INVALID_WORKSPACE');
  const sha = resolveRef(source, ref);
  git(target, ['init', '-q', '--template=']);
  git(target, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--depth=1', pathToFileURL(source).href, sha]);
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

const commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const branch = z.strictObject({
  base: z.string().regex(/^[\w-]+$/),
  paths: z.array(z.string().regex(/^(?:[\w.-]+\/)*[\w.-]+(?:\/|\*\*|\/\*\*)?$/)
    .refine(rule => !rule.split('/').some(part => part === '..' || part === '.'))).nonempty(),
});
export function allowsPath(rules: string[], path: string) {
  return rules.includes(path) || rules.some(rule => {
    const prefix = rule.endsWith('/**') ? rule.slice(0, -2) : rule.endsWith('/') ? rule : '';
    return prefix.length > 0 && path.startsWith(prefix);
  });
}
export function gitPlan(policy: z.infer<typeof branch>, input: unknown, live: Baseline): Plan {
  const { base, files } = z.strictObject({ base: commit, files: z.record(z.string(), z.string().max(32768)) }).parse(input);
  const paths = Object.keys(files).sort();
  if (base !== live.version || !paths.length || paths.length > 32 || paths.some(path =>
    path.split('/').some(part => !part || part.startsWith('.') || /[\\\u0000-\u001f\u007f]/.test(part)) ||
    !allowsPath(policy.paths, path) ||
    files[path].includes('\0') || !files[path].isWellFormed())) throw Error('INVALID_TREE');
  const treeDigest = digest({ base, files });
  return { payload: { base, files, treeDigest, createBranch: 'detent/' + treeDigest.slice(0, 20),
    openRequestAgainst: policy.base, force: false, merge: false }, units: 1,
    impact: '从 ' + policy.base + ' 的 ' + base.slice(0, 12) + ' 新建分支并提合并请求。只改 ' +
      paths.join('、') + '。不强推、不合入。' };
}
