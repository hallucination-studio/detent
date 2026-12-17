import { parse } from 'yaml';
import { z } from 'zod';
import { isPermittedServiceOrigin, redactOutbound, type Classification } from '../../gitlab/src/index.ts';
import { digest } from '../seal.ts';
import { allowsPath, branch, checkedFiles, commit, fileChanges, isValidRepoPath, refName } from './git.ts';
import { observation, responseBytes, visible, type Limits, type ObservationEnvelope } from './types.ts';
import { sealedTarget, type Baseline, type LocalOptions, type Plan, type Target } from './target.ts';

export interface GitLabObserveSource {
  baseUrl: string; readToken: string; level: Classification; allowedProjects?: (number | string)[];
}
const project = z.union([z.int().positive(), z.string().min(1).max(512).refine(isValidRepoPath)]);
const positive = z.int().positive();
const enc = encodeURIComponent;
export const gitlabQuery = z.strictObject({
  project: project.optional(),
  operation: z.enum(['project', 'members', 'hooks', 'branches', 'tags', 'releases', 'tree', 'file', 'compare',
    'merge_requests', 'mr_changes', 'pipelines', 'pipeline_jobs', 'job_trace']),
  ref: z.string().min(1).optional(), from: z.string().min(1).optional(), to: z.string().min(1).optional(),
  path: z.string().refine(isValidRepoPath).optional(), mrIid: positive.optional(), pipelineId: positive.optional(),
  jobId: positive.optional(), state: z.enum(['opened', 'merged', 'closed', 'all']).optional(),
});
const hookEvents = { issues_events: true, merge_requests_events: true, note_events: true, push_events: true,
  pipeline_events: true, enable_ssl_verification: true };
const hook = z.object({ id: positive, url: z.string(), ...Object.fromEntries(Object.keys(hookEvents).map(k => [k, z.boolean().optional()])) });
const object = z.record(z.string(), z.unknown());
type Row = z.infer<typeof object>;

function gitlabApi(baseUrl: string, readToken: string, send: typeof fetch, timeoutMs: number, writeToken?: string) {
  if (!isPermittedServiceOrigin(baseUrl) || !readToken.trim()) throw Error('INVALID_GITLAB_SOURCE');
  const root = baseUrl.replace(/\/(?:api\/v4\/?)?$/, '') + '/api/v4/projects';
  async function call(path: string, method = 'GET', body?: object, optional = false) {
    const token = method === 'GET' ? readToken : writeToken;
    if (!token) throw Error('MISSING_TOKEN');
    try {
      const res = await send(root + path, { method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'PRIVATE-TOKEN': token, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body) });
      if (res.ok && (method !== 'GET' || res.status !== 202)) return res;
      await res.body?.cancel();
      if (optional && res.status === 404) return;
      throw Error('UPSTREAM');
    } catch { throw Error(method === 'GET' ? 'GITLAB_READ_FAILED' : 'SEND_UNCERTAIN'); }
  }
  async function json(path: string, optional = false) {
    const res = await call(path, 'GET', undefined, optional);
    if (res) return object.parse(JSON.parse((await responseBytes(res, 8 << 20)).toString()));
  }
  async function write(path: string, body: object, method = 'POST') {
    const res = await call(path, method, body);
    const raw = (await responseBytes(res!, 2 << 20)).toString();
    return raw ? object.parse(JSON.parse(raw)) : {};
  }
  async function pages(path: string, stopAt?: (batch: Row[]) => boolean) {
    const rows: Row[] = [];
    for (let page = 1; page <= 10; page++) {
      const res = (await call(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page))!;
      const batch = z.array(object).max(100).parse(JSON.parse((await responseBytes(res, 8 << 20)).toString()));
      rows.push(...batch);
      if (stopAt?.(batch)) return rows;
      const next = res.headers.get('x-next-page');
      if (next === '' || next === null && batch.length < 100 && !res.headers.get('link')?.includes('rel="next"')) return rows;
      if (next && Number(next) !== page + 1) throw Error('PAGINATION_GAP');
    }
    throw Error('PAGINATION_LIMIT');
  }
  return { call, json, write, pages };
}

export function gitlabReader(baseUrl: string, token: string, send = fetch) {
  const { pages, json } = gitlabApi(baseUrl, token, send, 8000);
  return { pages, json };
}

async function traceTail(res: Response, max: number, secret: string) {
  const capacity = max + Math.max(65536, Buffer.byteLength(secret));
  let tail: Buffer = Buffer.alloc(0), size = 0;
  if (res.body) for await (const bytes of res.body) {
    size += bytes.byteLength;
    tail = Buffer.concat([tail, bytes]).subarray(-capacity);
  }
  const clean = Buffer.from(redactOutbound(tail.toString(), [secret]));
  return { data: clean.subarray(-max).toString().replace(/^\ufffd/, ''), truncated: size > max || clean.length > max };
}

export class GitLabObserver {
  constructor(private readonly config: GitLabObserveSource, private readonly send: typeof fetch = fetch) {}
  async read(input: z.infer<typeof gitlabQuery>, audience: Classification, limits: Limits): Promise<ObservationEnvelope> {
    const { baseUrl, readToken, level, allowedProjects } = this.config;
    const source = 'gitlab/' + input.operation;
    if (!baseUrl?.trim() || !readToken?.trim()) return observation('gitlab', source, 'unconfigured', '未配置 GitLab 只读身份');
    if (!visible(level, audience) || !isPermittedServiceOrigin(baseUrl) ||
        allowedProjects && !allowedProjects.map(String).includes(String(input.project)))
      return observation('gitlab', source, 'unauthorized', '项目或受众不在授权范围');
    try {
      const q = gitlabQuery.parse(input);
      const base = '/' + enc(project.parse(q.project));
      const api = gitlabApi(baseUrl, readToken, this.send, limits.timeoutMs);
      const query = (args: Record<string, string | undefined>) => {
        const pairs = Object.entries(args).filter((pair): pair is [string, string] => !!pair[1]);
        return pairs.length ? '?' + new URLSearchParams(pairs) : '';
      };
      let listed = 0;
      const list = (path: string) => api.pages(base + path, batch =>
        q.operation !== 'pipeline_jobs' && (listed += batch.length) > limits.maxRows);
      const required = z.string().min(1);
      let value: unknown;
      switch (q.operation) {
        case 'project': value = await api.json(base); break;
        case 'members': value = await list('/members/all'); break;
        case 'hooks': value = z.array(hook).parse(await list('/hooks')).map(item => {
          const url = new URL(item.url);
          return { ...item, url: url.origin + url.pathname };
        }); break;
        case 'branches': case 'tags': value = await list('/repository/' + q.operation); break;
        case 'releases': value = await list('/releases'); break;
        case 'tree': value = await list('/repository/tree' + query({ ref: q.ref, path: q.path })); break;
        case 'file': {
          const res = await api.call(base + '/repository/files/' + enc(required.parse(q.path)) + '/raw' + query({ ref: q.ref ?? 'HEAD' }));
          value = (await responseBytes(res!, 8 << 20)).toString();
          break;
        }
        case 'compare': value = await api.json(base + '/repository/compare' +
          query({ from: required.parse(q.from), to: required.parse(q.to) })); break;
        case 'merge_requests': value = await list('/merge_requests' + query({ state: q.state })); break;
        case 'mr_changes': value = await api.json(base + '/merge_requests/' + positive.parse(q.mrIid) + '/changes'); break;
        case 'pipelines': value = await list('/pipelines' + query({ ref: q.ref })); break;
        case 'pipeline_jobs': value = await list('/pipelines/' + positive.parse(q.pipelineId) + '/jobs'); break;
        case 'job_trace': {
          const res = await api.call(base + '/jobs/' + positive.parse(q.jobId) + '/trace');
          return observation('gitlab', source, 'ok', '作业日志末尾', await traceTail(res!, limits.maxBytes, readToken));
        }
      }
      // Keep failing required jobs visible when the caller's row or byte budget cuts the presentation.
      if (q.operation === 'pipeline_jobs' && Array.isArray(value) &&
          (value.length > limits.maxRows || Buffer.byteLength(JSON.stringify(value)) > limits.maxBytes)) {
        const priority = (job: Row) => Number(job.allow_failure === true || job.status === 'success');
        value.sort((left, right) => priority(left) - priority(right));
      }
      const truncated = Array.isArray(value) && value.length > limits.maxRows;
      const data = JSON.parse(JSON.stringify(truncated ? (value as Row[]).slice(0, limits.maxRows) : value,
        (key, v) => /(?:token|password|secret|private_key)$/i.test(key) ? undefined :
          typeof v === 'string' ? redactOutbound(v, [readToken], true) : v));
      const raw = typeof data === 'string' ? data : JSON.stringify(data);
      const oversized = Buffer.byteLength(raw) > limits.maxBytes;
      return observation('gitlab', source, 'ok', q.operation, { truncated: truncated || oversized,
        data: oversized ? Buffer.from(raw).subarray(0, limits.maxBytes).toString() : data });
    } catch { return observation('gitlab', source, 'unavailable', '无法核实 GitLab 数据'); }
  }
}

export function verifyNoGateWeakening(files: Record<string, string | null>, deleteFiles: readonly string[] = []) {
  const denied = () => { throw Error('SELF_REPAIR_WEAKENS_GATE'); };
  const testFile = /(?:^|\/)(?:__tests__\/.*|tests?\/.*|.*\.(?:test|spec)\.[a-z0-9]+|test_[^/]+\.py|[^/]+_test\.(?:go|py|rs))$/i;
  for (const path of [...deleteFiles, ...Object.keys(files).filter(p => files[p] === null)])
    if (path === '.gitlab-ci.yml' || testFile.test(path)) denied();
  const ci = files['.gitlab-ci.yml'];
  if (ci !== undefined) {
    function inspect(value: unknown) {
      if (!value || typeof value !== 'object') return;
      for (const [key, field] of Object.entries(value)) {
        if (key === 'allow_failure' && String(field).toLowerCase() === 'true' ||
            key === 'when' && field === 'manual') denied();
        inspect(field);
      }
    }
    try { inspect(parse(ci!, { maxAliasCount: 100 })); }
    catch { denied(); }
  }
}

const part = z.string().regex(/^[\w-][\w.-]{0,254}$/);
export const gitlabOpsAction = z.strictObject({
  kind: z.literal('gitlab_ops'),
  op: z.enum(['create_project', 'init_empty_repo', 'configure_webhook', 'create_branch', 'append_commit_cas',
    'create_tag_and_release', 'open_mr', 'merge_mr']),
  namespaceId: positive.optional(), namespacePath: refName.optional(), path: part.optional(), projectId: positive.optional(),
  allowedPaths: branch.shape.paths.optional(), allowedBranchPrefixes: branch.shape.allowedBranchPrefixes,
  targetBranch: refName.optional(), defaultBranch: refName.optional(), sourceBranch: refName.optional(),
  ref: refName.optional(), tagName: refName.optional(), mrIid: positive.optional(),
  requiredJobs: z.array(z.string().min(1)).optional(), requireGreenPipeline: z.boolean().optional(), allowGateModification: z.boolean().optional(),
  webhookUrl: z.url().refine(isPermittedServiceOrigin).optional(),
});
type Action = z.infer<typeof gitlabOpsAction>;
const detail = z.string().min(1).max(512);
const changes = fileChanges.extend({ commitMessage: detail.optional() });
const fields = {
  create_project: z.strictObject({ name: detail.optional(), path: part.optional(), namespacePath: refName.optional() }),
  init_empty_repo: changes.extend({ defaultBranch: refName.optional() }),
  configure_webhook: z.strictObject({}),
  create_branch: z.strictObject({ branch: refName, ref: refName.optional() }),
  append_commit_cas: changes.extend({ mrIid: positive.optional(), expectedSourceSha: commit.optional() }),
  create_tag_and_release: z.strictObject({ tagName: refName.optional(), ref: refName.optional(),
    message: detail.optional(), name: detail.optional(), description: z.string().max(65536).optional() }),
  open_mr: z.strictObject({ expectedSourceSha: commit }),
  merge_mr: z.strictObject({ mrIid: positive.optional(), expectedSourceSha: commit.optional(),
    expectedTargetSha: commit.optional(), removeSourceBranch: z.boolean().optional() }),
};

export function gitlabOpsPlan(action: Action, input: unknown, live: Baseline): Plan {
  const { op } = action;
  const state = object.parse(live.state);
  const candidate = fields[op].parse(input);
  const fixed = (a: unknown, b: unknown) => {
    if (a !== undefined && a !== b) throw Error('INVALID_BASELINE');
  };
  if ('mrIid' in candidate) fixed(candidate.mrIid, state.mrIid);
  if ('expectedSourceSha' in candidate) fixed(candidate.expectedSourceSha, state.sourceSha);
  if ('expectedTargetSha' in candidate) fixed(candidate.expectedTargetSha, state.targetSha);
  if ('ref' in candidate) fixed(candidate.ref, state.ref);
  if ('path' in candidate) fixed(candidate.path, state.path);
  if ('namespacePath' in candidate) fixed(candidate.namespacePath, state.namespacePath);
  if ('tagName' in candidate) fixed(candidate.tagName, state.tagName);
  if ('defaultBranch' in candidate) fixed(candidate.defaultBranch, state.defaultBranch);
  if ('branch' in candidate && action.allowedBranchPrefixes &&
      !action.allowedBranchPrefixes.some(p => candidate.branch.startsWith(p))) throw Error('INVALID_BRANCH_NAME');
  if ('files' in candidate) {
    if (op === 'append_commit_cas' && !action.allowGateModification)
      verifyNoGateWeakening(candidate.files, candidate.deleteFiles);
    const changes = checkedFiles(fileChanges.parse({ files: candidate.files, deleteFiles: candidate.deleteFiles }), action.allowedPaths);
    if (op === 'init_empty_repo' && changes.deleteFiles) throw Error('INVALID_TREE');
  }
  const payload = { ...state, op, candidate };
  const touched = 'files' in candidate ? [...Object.keys(candidate.files), ...candidate.deleteFiles ?? []] : [];
  return { payload, units: 1, impact: '在 GitLab 执行一次 ' + op + '，按已核实的项目与版本写入。' +
    (touched.length ? '涉及 ' + touched.sort().join('、') + '。' : '') };
}

type Options = LocalOptions & {
  baseUrl: string; readToken: string; writeToken: string; webhookSecret?: string;
  botId?: number; projectId?: number; namespacePath?: string; path?: string; mrIid?: number; defaultBranch?: string; ref?: string; tagName?: string;
};
type Attempt = { expectedVersion: string; branch?: string; mrIid?: number; expectedSourceSha?: string; expectedTargetSha?: string };
const head = z.object({ commit: z.object({ id: commit, message: z.string().optional() }) });
const mrSchema = z.object({
  author: z.object({ id: positive }).optional(), state: z.string(), source_branch: refName, target_branch: refName, source_project_id: positive.nullish(),
  target_project_id: positive.nullish(), sha: commit.nullish(), has_conflicts: z.boolean().optional(),
  draft: z.boolean().optional(), work_in_progress: z.boolean().optional(), merge_commit_sha: commit.nullish(),
  head_pipeline: z.object({ id: positive, sha: commit, status: z.string() }).nullish(),
});

export function gitlabOpsTarget(options: Options): Target {
  const { baseUrl, readToken, writeToken, webhookSecret, signingKey } = options;
  const a = gitlabOpsAction.parse(options.policy.action);
  const { op, namespaceId, webhookUrl } = a;
  const projectId = op === 'create_project' ? undefined : positive.parse(a.projectId ?? options.projectId);
  const namespacePath = a.namespacePath ?? options.namespacePath;
  const path = a.path ?? options.path;
  const mrIid = a.mrIid ?? options.mrIid;
  const defaultBranch = refName.parse(a.defaultBranch ?? options.defaultBranch ?? a.targetBranch ?? 'main');
  const ref = refName.parse(a.ref ?? options.ref ?? defaultBranch);
  const tagName = a.tagName ?? options.tagName;
  if (!writeToken?.trim() || writeToken.trim() === readToken.trim() || [readToken, writeToken].includes(signingKey) ||
      a.projectId && options.projectId && options.projectId !== a.projectId ||
      op === 'configure_webhook' && (!webhookUrl || !webhookSecret?.trim())) throw Error('INVALID_GITLAB_TARGET');
  const api = gitlabApi(baseUrl, readToken, options.fetch ?? fetch, 8000, writeToken);
  const root = op === 'create_project' ? '/' + enc(refName.parse(namespacePath) + '/' + part.parse(path)) : '/' + projectId;
  const branchUrl = (name: string) => root + '/repository/branches/' + enc(name);
  const mrUrl = () => root + '/merge_requests/' + positive.parse(mrIid);
  const tagUrl = () => root + '/repository/tags/' + enc(refName.parse(tagName));
  const releaseUrl = () => root + '/releases/' + enc(refName.parse(tagName));
  const hooks = async () => z.array(hook).parse(await api.pages(root + '/hooks')).filter(row => row.url === webhookUrl);
  const getHead = async (name: string) => head.parse(await api.json(branchUrl(name))).commit;
  const readMR = async () => mrSchema.parse(await api.json(mrUrl()));
  const opened = () => api.pages(root + '/merge_requests?state=opened&source_branch=' + enc(refName.parse(a.sourceBranch)) +
    '&target_branch=' + enc(refName.parse(a.targetBranch)));
  async function green(mr: z.infer<typeof mrSchema>, sha: string) {
    const pipeline = mr.head_pipeline ?? (await api.pages(root + '/pipelines?sha=' + sha +
      '&ref=' + enc(mr.source_branch), () => true))[0];
    if (!pipeline || pipeline.sha !== sha || pipeline.status !== 'success') return false;
    const jobs = await api.pages(root + '/pipelines/' + positive.parse(pipeline.id) + '/jobs');
    return jobs.length > 0 && jobs.every(job => job.allow_failure === true || job.status === 'success') &&
      (a.requiredJobs ?? []).every(name => jobs.some(job => job.name === name && job.status === 'success'));
  }
  function baseline(state: Row, version = digest(state)): Baseline {
    return { contract: 'detent-cas-v1', state: { ...state, projectId: projectId ?? state.projectId }, version, stopVerified: true, stop: '暂停后续写入，按项目审计记录核查现场' };
  }
  async function read() {
    switch (op) {
      case 'create_project': {
        positive.parse(namespaceId);
        const found = await api.json(root, true);
        return baseline({ namespaceId, exists: !!found, ...(found && { projectId: positive.parse(found.id) }), namespacePath, path });
      }
      case 'init_empty_repo': {
        const info = await api.json(root);
        if (info?.empty_repo !== true) throw Error('REPO_NOT_EMPTY');
        return baseline({ empty: true, defaultBranch }, 'empty');
      }
      case 'configure_webhook': {
        const matches = await hooks();
        if (matches.length > 1) throw Error('AMBIGUOUS_HOOK');
        return baseline({ webhookUrl, hooks: matches });
      }
      case 'create_branch': return baseline({ ref }, commit.safeParse(ref).success ?
        commit.parse((await api.json(root + '/repository/commits/' + enc(ref)))?.id) : (await getHead(ref)).id);
      case 'create_tag_and_release': {
        const revision = await api.json(root + '/repository/commits/' + enc(ref));
        const tag = await api.json(tagUrl(), true);
        const existing = await api.json(releaseUrl(), true);
        return baseline({ ref, tagName, tagSha: tag ? head.parse(tag).commit.id : null,
          released: existing ? refName.parse(existing.tag_name) : null }, commit.parse(revision?.id));
      }
      case 'open_mr': {
        const source = refName.parse(a.sourceBranch);
        const sourceSha = (await getHead(source)).id;
        if ((await opened()).length) throw Error('MR_EXISTS');
        return baseline({ sourceSha, sourceBranch: source, targetBranch: refName.parse(a.targetBranch) }, sourceSha);
      }
      case 'append_commit_cas': case 'merge_mr': {
        const mr = await readMR();
        const sourceSha = (await getHead(mr.source_branch)).id;
        const state = { mrIid, sourceBranch: mr.source_branch, targetBranch: mr.target_branch, sourceSha,
          opened: mr.state === 'opened' && (!mr.sha || mr.sha === sourceSha) &&
            (mr.source_project_id === undefined || mr.source_project_id === projectId) &&
            (mr.target_project_id === undefined || mr.target_project_id === projectId) };
        if (op === 'append_commit_cas') {
          if (options.policy.delegatedAutoApprove && (!options.botId || mr.author?.id !== options.botId ||
              !mr.source_branch.startsWith('detent/') || !state.opened || mr.source_project_id !== projectId ||
              mr.head_pipeline?.sha !== sourceSha || mr.head_pipeline.status !== 'failed')) throw Error('NOT_BOT_FAILURE');
          return baseline(state, sourceSha);
        }
        if (a.allowedPaths && options.policy.delegatedAutoApprove) {
          const diff = await api.json(mrUrl() + '/changes');
          const changes = z.array(z.object({ old_path: z.string(), new_path: z.string() })).nonempty().parse(diff?.changes);
          if (diff?.overflow !== false || diff.sha !== sourceSha ||
              !changes.every(d => [d.old_path, d.new_path].every(path => isValidRepoPath(path) && allowsPath(a.allowedPaths!, path))))
            throw Error('OUT_OF_SCOPE');
        }
        const targetSha = (await getHead(mr.target_branch)).id;
        return baseline({ ...state, targetSha, draft: !!(mr.draft || mr.work_in_progress),
          conflictFree: mr.has_conflicts === false, allRequiredJobsGreen: a.requireGreenPipeline !== false && await green(mr, sourceSha) }, sourceSha + ':' + targetSha);
      }
    }
  }

  const target = sealedTarget<Attempt>(options, {
    read,
    async prepare(r, live) {
      const { expectedVersion, effectId } = r;
      const input = object.parse(r.payload).candidate;
      let plan: Plan;
      try { plan = gitlabOpsPlan(a, input, live); } catch { return; }
      if ([readToken, writeToken, webhookSecret, signingKey].some(k => k && JSON.stringify(r.payload).includes(k))) return;
      const state = object.parse(live.state);
      const record: Attempt = { expectedVersion };
      const suffix = '\n\ndetent-effect: ' + effectId + '\ndetent-request: ' + digest(r);
      const actions: Row[] = [];
      if (op === 'create_project' && state.exists) return;
      if (op === 'append_commit_cas' || op === 'merge_mr') {
        const branch = refName.parse(state.sourceBranch);
        if (!state.opened || a.targetBranch && a.targetBranch !== state.targetBranch ||
            a.sourceBranch && a.sourceBranch !== branch ||
            a.allowedBranchPrefixes && !a.allowedBranchPrefixes.some(p => branch.startsWith(p))) return;
        record.mrIid = mrIid;
        record.expectedSourceSha = commit.parse(state.sourceSha);
        record.branch = branch;
        if (op === 'merge_mr') {
          if (state.draft || !state.conflictFree || a.requireGreenPipeline !== false && !state.allRequiredJobsGreen) return;
          record.expectedTargetSha = commit.parse(state.targetSha);
          // A long job listing may have outlived either head. GitLab only accepts a source SHA on PUT.
          if ((await getHead(branch)).id !== record.expectedSourceSha ||
              (await getHead(refName.parse(state.targetBranch))).id !== record.expectedTargetSha) return;
        }
      }
      if (op === 'create_branch') record.branch = fields.create_branch.parse(input).branch;
      if (op === 'create_tag_and_release' && (state.tagSha && state.tagSha !== expectedVersion ||
          state.released && state.released !== tagName)) return;
      if (op === 'init_empty_repo' || op === 'append_commit_cas') {
        const { files, deleteFiles = [] } = checkedFiles(fields[op].parse(input), a.allowedPaths);
        for (const file_path of [...Object.keys(files), ...deleteFiles].sort()) {
          const existing = op === 'append_commit_cas' &&
            await api.json(root + '/repository/files/' + enc(file_path) + '?ref=' + expectedVersion, true);
          const remove = deleteFiles.includes(file_path);
          if (remove && !existing) return;
          actions.push({ file_path, action: remove ? 'delete' : existing ? 'update' : 'create',
            ...(!remove && { content: files[file_path] }),
            ...(existing && !!existing.last_commit_id && { last_commit_id: commit.parse(existing.last_commit_id) }) });
        }
        if (op === 'append_commit_cas' && digest(await read()) !== digest(live)) return;
      }
      return { plan, record, async execute(check, seals) {
        await check();
        switch (op) {
          case 'create_project': {
            const created = await api.write('', { path, name: fields.create_project.parse(input).name ?? path,
              namespace_id: namespaceId, visibility: 'private' });
            seals.put(effectId + '.task', { projectId: positive.parse(created.id), requestDigest: digest(r) });
            break;
          }
          case 'configure_webhook': {
            const id = z.array(hook).parse(state.hooks)[0]?.id;
            await api.write(root + '/hooks' + (id ? '/' + id : ''), { url: webhookUrl, token: webhookSecret, ...hookEvents },
              id ? 'PUT' : 'POST');
            break;
          }
          case 'create_branch': await api.write(root + '/repository/branches', { branch: record.branch, ref: expectedVersion }); break;
          case 'init_empty_repo': case 'append_commit_cas': {
            await api.write(root + '/repository/commits', { branch: record.branch ?? defaultBranch, actions,
              ...(op === 'append_commit_cas' && { start_sha: expectedVersion }),
              commit_message: (fields[op].parse(input).commitMessage ?? 'detent ' + op) + suffix });
            break;
          }
          case 'create_tag_and_release': {
            const data = fields.create_tag_and_release.parse(input);
            if (!state.tagSha) await api.write(root + '/repository/tags', { tag_name: tagName,
              ref: expectedVersion, message: data.message ?? tagName });
            if (!state.released) {
              await check();
              await api.write(root + '/releases', { tag_name: tagName, name: data.name ?? tagName,
                description: data.description ?? '' });
            }
            break;
          }
          case 'open_mr': await api.write(root + '/merge_requests', { source_branch: a.sourceBranch, target_branch: a.targetBranch,
            title: a.sourceBranch + ' → ' + a.targetBranch, description: suffix, remove_source_branch: false }); break;
          case 'merge_mr': await api.write(mrUrl() + '/merge', { sha: record.expectedSourceSha,
            should_remove_source_branch: !!fields.merge_mr.parse(input).removeSourceBranch }, 'PUT'); break;
        }
      } };
    },
    async reconcile(effectId, record, seals) {
      const { requestDigest, expectedVersion, expectedSourceSha, expectedTargetSha } = record;
      const applied = { effectId, requestDigest, applied: 1, result: 'applied' as const };
      const suffix = 'detent-effect: ' + effectId + '\ndetent-request: ' + requestDigest;
      switch (op) {
        case 'create_project': {
          const found = await api.json(root, true);
          if (!found || !positive.safeParse(found.id).success ||
              seals.has(effectId + '.task') && seals.get<{ projectId: number }>(effectId + '.task').projectId !== found.id) return;
          break;
        }
        case 'configure_webhook': {
          if (!(await hooks()).some(row => Object.keys(hookEvents).every(key => (row as Row)[key] === true))) return;
          break;
        }
        case 'init_empty_repo':
          if (!(await getHead(defaultBranch)).message?.trimEnd().endsWith(suffix)) return;
          break;
        case 'create_branch': {
          const found = await api.json(branchUrl(record.branch!), true);
          if (!found || head.parse(found).commit.id !== expectedVersion) return;
          break;
        }
        case 'append_commit_cas': {
          const matches = (row: Row) => typeof row.message === 'string' && row.message.trimEnd().endsWith(suffix) &&
            (!row.parent_ids || Array.isArray(row.parent_ids) && row.parent_ids[0] === expectedVersion);
          const rows = await api.pages(root + '/repository/commits?ref_name=' + enc(record.branch!), batch => batch.some(matches));
          if (!rows.some(matches)) return;
          break;
        }
        case 'create_tag_and_release': {
          const tag = await api.json(tagUrl(), true);
          if (!tag || head.parse(tag).commit.id !== expectedVersion || (await api.json(releaseUrl(), true))?.tag_name !== tagName) return;
          break;
        }
        case 'open_mr': {
          if (!(await opened()).some(item => item.source_branch === a.sourceBranch && item.target_branch === a.targetBranch &&
              item.sha === expectedVersion && String(item.description).trimEnd().endsWith(suffix))) return;
          break;
        }
        case 'merge_mr': {
          const mr = await readMR();
          if (mr.state !== 'merged' || !mr.merge_commit_sha || record.mrIid !== mrIid) return;
          const result = z.object({ id: commit, parent_ids: z.array(commit) })
            .parse(await api.json(root + '/repository/commits/' + mr.merge_commit_sha));
          if (result.id !== mr.merge_commit_sha || result.id !== expectedSourceSha && !result.parent_ids.includes(expectedSourceSha!)) return;
          const first = result.parent_ids[0];
          if (first && first !== expectedTargetSha && result.id !== expectedSourceSha)
            return { ...applied, detail: 'CONCURRENT_TARGET_ADVANCE:' + first };
          break;
        }
      }
      return applied;
    },
  });
  target.forCandidate = input => {
    const args = fields[op].parse(input);
    return gitlabOpsTarget({ ...options,
      mrIid: mrIid ?? ('mrIid' in args ? args.mrIid : undefined),
      tagName: tagName ?? ('tagName' in args ? args.tagName : undefined),
      ref: options.ref ?? ('ref' in args ? args.ref : undefined) });
  };
  return target;
}
