import { allowsPath, isValidRepoPath, sanitizeMrText } from '../connectors/git.ts';
import { checkedPath } from '../connectors/http.ts';
import { queryString } from '../connectors/types.ts';
import { EMPTY_REPO_REVISION, type GatewayActionRequest, type HubAutoApproveRule } from '../contracts.ts';
import { guardHeaders, readResponse, send, type ExchangeResult, type WriteGuards } from '../exchange/http.ts';
import type { Service } from '../keyring/index.ts';
import { isHubRepo, matchesRepoIdentity, type HubRepoIds, type RepoAliases } from './classifier.ts';

type GitRequest = Extract<GatewayActionRequest, { carrier: 'git' }>;
type Merge = Extract<GitRequest, { action: 'merge_mr' }>;
type Rule = Extract<HubAutoApproveRule, { kind: 'gitlab_mr_merge' }>;
type GitOptions = WriteGuards & { binarySecrets?: () => readonly string[] };
type Fields = Record<string, unknown>;
const record = (value: unknown): Fields => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
const enc = (value: string | number) => encodeURIComponent(String(value));
const project = (repo: string | number) => '/projects/' + enc(repo);

async function api(s: Service<'git'>, path: string, opts: GitOptions, method = 'GET',
  body?: Fields, query?: Record<string, string>,
  mode?: Extract<GitRequest, { action: 'api_get' }>['responseMode']): Promise<ExchangeResult> {
  const read = method === 'GET' || method === 'HEAD';
  const token = read ? s.readToken : s.writeToken;
  if (!read && !token) throw Error('MISSING_WRITE_IDENTITY');
  checkedPath(path);
  const url = new URL(s.origin);
  url.pathname = url.pathname.replace(/\/$/, '') + s.apiPathPrefix.replace(/\/$/, '') + path;
  url.search = queryString(query ?? {});
  const headers = new Headers();
  if (token) headers.set(s.provider === 'gitlab' ? 'Private-Token' : 'Authorization',
    s.provider === 'gitlab' ? token : 'Bearer ' + token);
  if (body) headers.set('Content-Type', 'application/json');
  const payload = body && JSON.stringify(body);
  if (!read) {
    guardHeaders(headers, opts);
    await opts.beforeSend?.();
  }
  const response = await send(s, url, method, headers, payload, AbortSignal.timeout(30000), { ca: s.ca });
  return readResponse(response, method, mode, s, opts.binarySecrets);
}

async function readObject(s: Service<'git'>, path: string) {
  const result = await api(s, path, {});
  if (result.status !== 200 || !Object.keys(record(result.data)).length) throw Error('GIT_READ_FAILED');
  return record(result.data);
}

async function* readPages(s: Service<'git'>, path: string) {
  for (let page = 1; page <= 100; page++) {
    const result = await api(s, path, {}, 'GET', undefined, { per_page: '100', page: String(page) });
    if (result.status !== 200 || !Array.isArray(result.data)) throw Error('GIT_READ_FAILED');
    const next = result.headers?.get('x-next-page');
    const current = result.headers?.get('x-page');
    if (current && current !== String(page) || next && (next !== String(page + 1) || !result.data.length))
      throw Error('GIT_READ_FAILED');
    yield result.data as unknown[];
    if (next === '' || !next && result.data.length < 100) return;
  }
  throw Error('GIT_READ_FAILED');
}

async function mergeBaseline(s: Service<'git'>, req: Merge) {
  const root = project(req.repo);
  const mr = await readObject(s, root + '/merge_requests/' + req.mrIid);
  if (mr.state !== 'opened' || mr.sha !== req.expectedSourceSha || mr.has_conflicts === true ||
      mr.draft === true || mr.work_in_progress === true || mr.merge_status === 'cannot_be_merged')
    throw Error('STALE');
  if (req.expectedTargetSha) {
    if (typeof mr.target_branch !== 'string') throw Error('STALE');
    const target = await readObject(s, root + '/repository/branches/' + enc(mr.target_branch));
    if (record(target.commit).id !== req.expectedTargetSha) throw Error('STALE');
  }
  return mr;
}

export async function verifyMergeRule(s: Service<'git'>, req: Merge, rule: Rule, hubRepoIds?: HubRepoIds,
  repoAliases?: RepoAliases) {
  if (!s.readToken || s.provider !== 'gitlab' || !matchesRepoIdentity(req.repo, rule.repo, repoAliases) ||
      isHubRepo(hubRepoIds, req.repo, repoAliases)) return false;
  const root = project(req.repo);
  const mr = await mergeBaseline(s, req);
  if (mr.source_branch !== rule.sourceBranch || mr.target_branch !== rule.targetBranch ||
      mr.source_project_id !== mr.target_project_id ||
      isHubRepo(hubRepoIds, String(mr.target_project_id ?? mr.project_id), repoAliases)) return false;
  if (rule.requireGreenPipeline || rule.requiredJobs?.length) {
    const head = record(mr.head_pipeline ?? mr.pipeline);
    if (!Number.isSafeInteger(head.id) || Number(head.id) <= 0) return false;
    const path = root + '/pipelines/' + head.id;
    const pipeline = await readObject(s, path);
    if (pipeline.status !== 'success' || pipeline.sha !== req.expectedSourceSha ||
        pipeline.id !== undefined && pipeline.id !== head.id) return false;
    if (rule.requiredJobs?.length) {
      const missing = new Set(rule.requiredJobs);
      for await (const jobs of readPages(s, path + '/jobs')) {
        for (const job of jobs) {
          const { name, status } = record(job);
          if (status === 'success' && typeof name === 'string') missing.delete(name);
        }
        if (!missing.size) break;
      }
      if (missing.size) return false;
    }
  }
  const { allowedPaths } = rule;
  if (allowedPaths) {
    let count = 0;
    for await (const diffs of readPages(s, root + '/merge_requests/' + req.mrIid + '/diffs')) {
      for (const diff of diffs) {
        const { new_path, old_path } = record(diff);
        if (![new_path, old_path].every(p => typeof p === 'string' && allowsPath(allowedPaths, p))) return false;
        count++;
      }
    }
    if (!count || mr.changes_count !== undefined && Number(mr.changes_count) !== count) return false;
  }
  return true;
}

async function pushBody(s: Service<'git'>, req: Extract<GitRequest, { action: 'push_files' }>, opts: GitOptions) {
  if (req.changes.some(c => !isValidRepoPath(c.path))) throw Error('INVALID_REPO_PATH');
  const root = project(req.repo) + '/repository';
  const branch = await api(s, root + '/branches/' + enc(req.branch), {});
  const existing = branch.status === 200;
  if (existing ? !req.force && record(record(branch.data).commit).id !== req.baseSha : branch.status !== 404)
    throw Error('STALE');
  const actions: Fields[] = [];
  for (const c of req.changes) {
    if (c.content !== null && c.encoding === 'base64' && Buffer.from(c.content, 'base64').toString('base64') !== c.content)
      throw Error('INVALID_CONTENT');
    const file_path = c.path;
    // GitLab distinguishes create from update. Inspect metadata at the frozen revision only.
    const file = req.baseSha === EMPTY_REPO_REVISION ? undefined :
      await api(s, root + '/files/' + enc(file_path), {}, 'HEAD', undefined, { ref: req.baseSha });
    const present = file?.status === 200;
    const last = file?.headers?.get('x-gitlab-last-commit-id');
    if (present ? !last : file && file.status !== 404 || c.content === null) throw Error('STALE');
    const baseline = present ? { last_commit_id: last } : {};
    if (c.content === null) actions.push({ action: 'delete', file_path, ...baseline });
    else {
      actions.push({ action: present ? 'update' : 'create', file_path, ...baseline,
        content: c.content, encoding: c.encoding === 'base64' ? 'base64' : 'text' });
      if (c.mode) actions.push({ action: 'chmod', file_path, execute_filemode: c.mode === '100755' });
    }
  }
  return { branch: req.branch, actions, force: req.force,
    start_sha: req.baseSha === EMPTY_REPO_REVISION || existing && !req.force ? undefined : req.baseSha,
    commit_message: req.commitMessage + (opts.effectId ? '\n\nDetent-Effect: ' + opts.effectId : ''),
  };
}

export async function executeGitAction(s: Service<'git'>, r: GitRequest, options: GitOptions = {}): Promise<ExchangeResult> {
  if (r.action === 'api_get') {
    const path = checkedPath(r.path);
    const full = r.repo !== undefined && !/^\/(?:projects|groups|repos)(?:\/|$)/.test(path)
      ? (s.provider === 'github' ? '/repos/' + String(r.repo).split('/').map(enc).join('/') : project(r.repo)) + path : path;
    return api(s, full, options, 'GET', undefined, r.query, r.responseMode);
  }
  if (s.provider !== 'gitlab') throw Error('UNSUPPORTED_GIT_ACTION');
  const root = 'repo' in r ? project(r.repo) : '';
  const write = (path: string, body?: Fields, method = 'POST') => api(s, root + path, options, method, body);
  switch (r.action) {
    case 'create_project':
      return write('/projects', { name: r.name, path: r.path, namespace_id: r.namespaceId,
        default_branch: r.defaultBranch, visibility: r.visibility });
    case 'create_branch': return write('/repository/branches', { branch: r.branch, ref: r.ref });
    case 'delete_branch': return write('/repository/branches/' + enc(r.branch), undefined, 'DELETE');
    case 'push_files': return write('/repository/commits', await pushBody(s, r, options));
    case 'open_mr': return write('/merge_requests', { source_branch: r.sourceBranch, target_branch: r.targetBranch,
      title: sanitizeMrText(r.title), description: sanitizeMrText(r.description, true) });
    case 'update_mr': return write('/merge_requests/' + r.mrIid, { title: r.title && sanitizeMrText(r.title),
      description: r.description && sanitizeMrText(r.description, true), state_event: r.stateEvent }, 'PUT');
    case 'merge_mr':
      await mergeBaseline(s, r);
      return write('/merge_requests/' + r.mrIid + '/merge', { sha: r.expectedSourceSha, squash: r.squash,
        should_remove_source_branch: r.removeSourceBranch }, 'PUT');
    case 'create_tag': return write('/repository/tags', { tag_name: r.tagName, ref: r.ref, message: r.message });
    case 'create_release': return write('/releases', { tag_name: r.tagName, name: r.name, ref: r.ref,
      description: sanitizeMrText(r.description, true) });
    case 'trigger_pipeline': return write('/pipeline', { ref: r.ref,
      variables: Object.entries(r.variables ?? {}).map(([key, value]) => ({ key, value })) });
    case 'retry_pipeline': {
      const path = '/pipelines/' + r.pipelineId;
      const pipeline = await readObject(s, root + path);
      if (pipeline.ref !== r.ref || pipeline.tag === true) throw Error('STALE');
      return write(path + '/retry');
    }
    case 'configure_webhook': {
      const url = new URL(r.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
          Object.keys(r.events).some(k => !/^[a-z_]+_events$/.test(k))) throw Error('INVALID_WEBHOOK');
      return write('/hooks', { ...r.events, url: url.href, token: s.webhookSecret, enable_ssl_verification: true });
    }
  }
}

export async function gitEvidence(s: Service<'git'>, r: GitRequest, effectId: string) {
  if (r.action === 'merge_mr') {
    const mr = await readObject(s, project(r.repo) + '/merge_requests/' + r.mrIid);
    if (mr.state === 'merged' && mr.sha === r.expectedSourceSha) return mr;
  }
  if (r.action === 'push_files') {
    const commit = await readObject(s, project(r.repo) + '/repository/commits/' + enc(r.branch));
    if (typeof commit.message === 'string' && commit.message.trimEnd().endsWith('\nDetent-Effect: ' + effectId) &&
        Array.isArray(commit.parent_ids) && (commit.parent_ids[0] ?? EMPTY_REPO_REVISION) === r.baseSha) return commit;
  }
}
