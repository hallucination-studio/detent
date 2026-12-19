import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isPermittedServiceOrigin, bounded, observation, type Limits } from './types.ts';
import { z } from 'zod';
import { digest } from '../seal.ts';
import type { Baseline, Plan } from './target.ts';

export function git(cwd: string, args: string[], timeout = 15000, maxBuffer = 1024 * 1024,
  protocol = 'file', token?: string, authHeader?: string) {
  return execFileSync('git', ['--no-optional-locks', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', ...args], { cwd, timeout, maxBuffer, encoding: 'utf8', stdio: 'pipe',
    env: { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: protocol,
      ...(token && { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader',
        GIT_CONFIG_VALUE_0: authHeader ?? 'Authorization: Basic ' + Buffer.from('oauth2:' + token).toString('base64') }) } });
}

export function resolveRepoRevision(repo: string, ref = 'HEAD', timeout?: number) {
  const sha = resolveRef(repo, ref, timeout);
  if (sha.length !== 40) throw Error('INVALID_REVISION');
  return sha;
}

export function syncRepoMirror(repo: string, options: {
  remoteUrl?: string; ref?: string; readToken?: string; authHeader?: string; timeoutMs?: number;
} = {}) {
  const { ref = 'HEAD', remoteUrl, readToken, authHeader, timeoutMs } = options;
  if (!remoteUrl) return resolveRepoRevision(repo, ref, timeoutMs);
  const url = URL.parse(remoteUrl);
  if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'file:' && !url.host || isPermittedServiceOrigin(remoteUrl)) ||
      /[\r\n\0]/.test((readToken ?? '') + (authHeader ?? '')) || !/^[\w][\w./-]*$/.test(ref)) throw Error('INVALID_MIRROR');
  const dest = ref === 'HEAD' || ref.startsWith('refs/') ? ref : 'refs/heads/' + ref;
  const tmp = 'refs/detent-fetch/' + randomUUID();
  try {
    mkdirSync(repo, { recursive: true, mode: 0o700 });
    if (!readdirSync(repo).length) git(repo, ['init', '-q', '--bare', '--template='], timeoutMs);
    if (dest !== 'HEAD') git(repo, ['check-ref-format', dest], timeoutMs);
    git(repo, ['-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'core.askPass=/bin/false',
      'fetch', '-q', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--', url.href, ref + ':' + tmp],
    timeoutMs, undefined, url.protocol.slice(0, -1), url.protocol === 'file:' ? undefined : readToken, authHeader);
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
  if (rules.includes('*') || rules.includes('**')) return isValidRepoPath(path);
  return rules.includes(path) || rules.some(rule => {
    const prefix = rule.endsWith('/**') ? rule.slice(0, -2) : rule.endsWith('/') ? rule : '';
    // Directory grants do not implicitly grant hidden files. Name the hidden component in the policy.
    return prefix.length > 0 && path.startsWith(prefix) && !path.slice(prefix.length).split('/').some(p => p.startsWith('.'));
  });
}
export const fileChanges = z.strictObject({
  files: z.record(z.string(), z.union([z.string().max(262144), z.null()])),
  deleteFiles: z.array(z.string()).max(128).optional(),
});
export function checkedFiles(input: z.infer<typeof fileChanges>, rules?: string[]) {
  const entries = Object.entries(input.files);
  const paths = [...Object.keys(input.files), ...input.deleteFiles ?? []].sort();
  if (!paths.length || paths.length > 128 || new Set(paths).size !== paths.length ||
      paths.some(path => !isValidRepoPath(path) || rules && !allowsPath(rules, path)) ||
      entries.some(([, body]) => body !== null && (Buffer.byteLength(body) > 262144 || body.includes('\0') || !body.isWellFormed())))
    throw Error('INVALID_TREE');
  const files = Object.fromEntries(entries.filter((pair): pair is [string, string] => pair[1] !== null));
  const deleteFiles = paths.filter(p => !Object.hasOwn(files, p));
  return { files, ...(deleteFiles.length && { deleteFiles }) };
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
export function gitPlan(policy: z.infer<typeof branch>, input: unknown, live: Baseline): Plan {
  const candidate = fileChanges.extend({ base: commit, branchName: z.string().optional(),
    title: z.string().optional(), summary: z.string().optional() }).parse(input);
  const { base, branchName } = candidate;
  const cleanTitle = candidate.title?.trim().replace(/(?:\r?\n)+/g, ' ');
  const cleanSummary = candidate.summary?.trim().replace(/\r\n/g, '\n');
  if (cleanTitle && (cleanTitle.length > 120 || /[\u0000-\u001f\u007f]/.test(cleanTitle))) throw Error('INVALID_MR_TITLE');
  if (cleanSummary && (cleanSummary.length > 2000 || cleanSummary.includes('\0') ||
      /^\s*detent-(?:effect|request|fence):/im.test(cleanSummary))) throw Error('INVALID_MR_SUMMARY');
  if (base !== live.version) throw Error('INVALID_TREE');
  if (branchName !== undefined && (!refName.safeParse(branchName).success ||
      !policy.allowedBranchPrefixes?.some(prefix => branchName.startsWith(prefix)))) throw Error('INVALID_BRANCH_NAME');
  const changes = checkedFiles(candidate, policy.paths);
  const treeDigest = digest({ base, ...changes });
  const createBranch = branchName ?? 'detent/' + treeDigest.slice(0, 20);
  return { payload: { base, ...changes, treeDigest, createBranch,
    ...(cleanTitle && { title: cleanTitle }), ...(cleanSummary && { summary: cleanSummary }),
    openRequestAgainst: policy.base, force: false, merge: false }, units: 1,
    impact: '从 ' + policy.base + ' 的 ' + base.slice(0, 12) + ' 新建分支 ' + createBranch + ' 并提合并请求。' +
      (Object.keys(changes.files).length ? '写入 ' + Object.keys(changes.files).sort().join('、') + '。' : '') +
      (changes.deleteFiles ? '删除 ' + changes.deleteFiles.join('、') + '。' : '') + '不强推、不合入。' };
}
