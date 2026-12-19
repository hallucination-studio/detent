// Pure functions. The host supplies only frozen candidates, resource slots and scrubbed reads.
const unknown = { state: 'unknown' };
const blocked = { check: false, delegateReady: false };
const oid = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const trailers = meta => 'detent-effect: ' + meta.effectId + '\ndetent-request: ' + meta.requestDigest;
const matches = (text, meta) => typeof text === 'string' && text.trimEnd().endsWith(trailers(meta));
const flags = { issues_events: true, merge_requests_events: true, note_events: true,
  push_events: true, pipeline_events: true, enable_ssl_verification: true };

export function transformHooks({ data }) {
  return data.map(row => {
    const safe = typeof row.url === 'string' ? row.url.replace('://[private]', '://private.invalid') : '';
    const url = new URL(safe);
    if (!['https:', 'http:'].includes(url.protocol)) throw Error('INVALID_URL');
    const clean = (url.origin + url.pathname).replace('://private.invalid', '://[private]');
    return { id: row.id, url: clean,
      ...Object.fromEntries(Object.keys(flags).map(k => [k, row[k] === true])) };
  });
}

export function prioritizeJobs({ data }) {
  const priority = job => job.allow_failure ? 3 : job.status === 'failed' ? 0 : job.status === 'success' ? 2 : 1;
  return [...data].sort((a, b) => priority(a) - priority(b));
}

function allowedPath(rules, path) {
  if (!path || typeof path !== 'string' || !path.isWellFormed() || /[\\\x00-\x1f\x7f]/.test(path) ||
      path.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')) return false;
  return rules.some(rule => {
    if (rule === '*' || rule === '**' || rule === path) return true;
    const prefix = rule.endsWith('/**') ? rule.slice(0, -2) : rule;
    return prefix.endsWith('/') && path.startsWith(prefix) && !path.slice(prefix.length).split('/').some(p => p.startsWith('.'));
  });
}
const permittedBranch = (resource, name) => resource.allowedBranchPrefixes?.some(prefix => name.startsWith(prefix));
function sameProject(mr, resource) {
  return [mr.source_project_id, mr.target_project_id].every(id => id === undefined || id === resource.projectId);
}
function opened({ input, resource, reads: { mr, source } }) {
  const sha = source.commit.id;
  return oid(sha) && mr.state === 'opened' && (!mr.sha || mr.sha === sha) &&
    (!mr.iid || mr.iid === input.mrIid) && sameProject(mr, resource) &&
    mr.target_branch === resource.targetBranch && (!input.expectedSourceSha || input.expectedSourceSha === sha);
}

export function planMergeMr(ctx) {
  const { input, resource, reads: { mr, source, target, lastSource, lastTarget, diff, pipelines, jobs } } = ctx;
  const sourceSha = source.commit.id, targetSha = target.commit.id;
  const pipeline = pipelines[0];
  if (!opened(ctx) || !oid(targetSha) || input.expectedTargetSha && targetSha !== input.expectedTargetSha ||
      lastSource.commit.id !== sourceSha || lastTarget.commit.id !== targetSha ||
      mr.draft || mr.work_in_progress || mr.has_conflicts !== false ||
      (resource.promotionOnly ? mr.source_branch !== resource.sourceBranch || input.removeSourceBranch :
        !permittedBranch(resource, mr.source_branch))) return blocked;
  if (diff.overflow !== false || diff.sha !== sourceSha || !diff.changes?.length ||
      !diff.changes.every(change => [change.old_path, change.new_path].every(p => allowedPath(resource.allowedPaths, p))))
    return blocked;
  if (!Number.isSafeInteger(pipeline?.id) || pipeline.id < 1 || pipeline.sha !== sourceSha || pipeline.status !== 'success' || pipeline.ref !== mr.source_branch ||
      mr.head_pipeline && (mr.head_pipeline.sha !== sourceSha || mr.head_pipeline.status !== 'success') ||
      !jobs?.length || !jobs.every(j => j.allow_failure === true || j.status === 'success') ||
      !resource.requiredJobs.every(name => jobs.some(j => j.name === name && j.status === 'success' && !j.allow_failure)))
    return blocked;
  const state = { sourceSha, targetSha, sourceBranch: mr.source_branch, targetBranch: mr.target_branch,
    pipelineId: pipeline.id, mrIid: input.mrIid };
  return { version: sourceSha + ':' + targetSha, state, payload: state, delegateReady: resource.promotionOnly === true,
    impact: '合入 !' + input.mrIid + '，从 ' + mr.source_branch + ' 到 ' + mr.target_branch + '。' };
}

export function reconcileMergeMr({ reads: { mr, commit }, resource, state }) {
  const { sourceSha, targetSha, sourceBranch, targetBranch, mrIid } = state;
  if (mr.state !== 'merged' || mr.iid && mr.iid !== mrIid || !sameProject(mr, resource) ||
      mr.source_branch !== sourceBranch || mr.target_branch !== targetBranch || mr.sha && mr.sha !== sourceSha ||
      !oid(mr.merge_commit_sha) || commit?.id !== mr.merge_commit_sha || !Array.isArray(commit.parent_ids) ||
      commit.id !== sourceSha && !commit.parent_ids.includes(sourceSha)) return unknown;
  const firstParentSha = commit.parent_ids[0];
  if (!oid(firstParentSha)) return unknown;
  return { state: 'applied', output: { mergeCommitSha: commit.id, firstParentSha, sourceSha, targetSha },
    ...(firstParentSha !== targetSha && { detail: 'CONCURRENT_TARGET_ADVANCE:' + firstParentSha }) };
}

export function planOpenMr({ resource, input, reads }) {
  const sourceBranch = input.sourceBranch ?? resource.sourceBranch;
  const sourceSha = reads.source.commit.id;
  if (sourceSha !== input.expectedSourceSha || reads.opened.length !== 0 ||
      (resource.promotionOnly ? sourceBranch !== resource.sourceBranch : !permittedBranch(resource, sourceBranch))) return blocked;
  return { version: sourceSha, state: { sourceBranch, sourceSha, title: input.title ?? sourceBranch + ' → ' + resource.targetBranch },
    delegateReady: resource.promotionOnly === true && !input.title };
}

export function reconcileOpenMr({ resource, reads, state, meta }) {
  const found = reads.opened.filter(mr => mr.state === 'opened' && sameProject(mr, resource) &&
    mr.source_branch === state.sourceBranch && mr.target_branch === resource.targetBranch &&
    mr.sha === state.sourceSha && matches(mr.description, meta));
  return found.length === 1 ? { state: 'applied', output: { mrIid: found[0].iid, sourceSha: state.sourceSha } } : unknown;
}

export function planBranch({ reads, input, resource }) {
  const sha = reads.commit.id;
  return oid(sha) && (!oid(input.ref) || input.ref === sha) && permittedBranch(resource, input.branch) ?
    { version: sha, state: { sha }, payload: { sha } } : blocked;
}

export function planCreateTagAndRelease({ reads: { commit, tag, release }, input }) {
  const sha = commit.id;
  if (!oid(sha) || oid(input.ref) && input.ref !== sha || tag && tag.commit?.id !== sha ||
      release && (release.tag_name !== input.tagName || release.commit?.id !== sha)) return blocked;
  return { version: sha, state: { sha, tagged: !!tag, released: !!release }, payload: { sha } };
}

export function reconcileRelease({ reads: { tag, release }, state, input }) {
  return tag?.commit?.id === state.sha && release?.tag_name === input.tagName && release.commit?.id === state.sha ?
    { state: 'applied', output: { tagName: input.tagName, commitSha: state.sha } } : unknown;
}

export function planConfigureWebhook({ reads, resource }) {
  const url = new URL(resource.webhookUrl);
  const found = reads.hooks.filter(row => row.url === url.href);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || found.length > 1 ||
      found.length && !Number.isSafeInteger(found[0].id)) return blocked;
  return { state: { events: { url: url.href, ...flags }, hookId: found[0]?.id } };
}

export function reconcileWebhook({ reads, state }) {
  const found = reads.hooks.filter(row => row.url === state.events.url);
  return found.length === 1 && (!state.hookId || found[0].id === state.hookId) &&
    Object.keys(flags).every(k => found[0][k] === true) ? { state: 'applied' } : unknown;
}

// Accept JSON or a conservative block-YAML subset. Unresolved aliases, directives, flow YAML
// and computed gate values require independent review instead of a self-repair grant.
export function verifyNoGateWeakening(files, deleteFiles = []) {
  const denied = () => { throw Error('SELF_REPAIR_WEAKENS_GATE'); };
  const tests = /(?:^|\/)(?:__tests__\/.*|tests?\/.*|.*\.(?:test|spec)\.[a-z0-9]+|test_[^/]+\.py|[^/]+_test\.(?:go|py|rs))$/i;
  for (const path of [...deleteFiles, ...Object.keys(files).filter(p => files[p] === null)])
    if (path === '.gitlab-ci.yml' || tests.test(path)) denied();
  const ci = files['.gitlab-ci.yml'];
  if (ci === undefined) return;
  function gate(key, value) {
    if (key === 'allow_failure' && String(value).toLowerCase() !== 'false' ||
        key === 'when' && !['always', 'on_success', 'on_failure', 'delayed'].includes(value)) denied();
  }
  function inspect(value) {
    if (value && typeof value === 'object') for (const [key, field] of Object.entries(value)) {
      gate(key, field);
      inspect(field);
    }
  }
  if (ci.trimStart().startsWith('{')) {
    const obj = JSON.parse(ci);
    if (!Object.keys(obj).length || /\\u[0-9a-f]{4}/i.test(ci) ||
        /"(?:allow_failure|when)"\s*:\s*"?(?:true|manual)"?/i.test(ci)) denied();
    return inspect(obj);
  }
  const levels = [];
  let count = 0, canNest = true;
  for (const raw of ci.split(/\r?\n/)) {
    if (/^\s*(?:#.*)?$/.test(raw)) continue;
    const line = raw.replace(/\s+#.*$/, '').trimEnd();
    const indent = line.length - line.trimStart().length;
    if (!count && indent || /[\t\\{}[\]&*!|>]|^\s*(?:---|%|\?)/.test(line)) denied();
    count++;
    while (levels.length && levels.at(-1).indent > indent) levels.pop();
    if (!levels.length || levels.at(-1).indent < indent) {
      if (!canNest) denied();
      levels.push({ indent, keys: new Set() });
    }
    const match = /^\s*(-\s+)?(?:(["']?)([\w.-]+)\2\s*:(?:\s+(.*))?)?$/.exec(line);
    if (!match) {
      if (!/^\s+-\s+[^:]+$/.test(line) || !indent) denied();
      canNest = false;
      continue;
    }
    const [, item, , key, scalar] = match;
    if (item && !indent || !key) denied();
    const keys = levels.at(-1).keys;
    if (item) keys.clear();
    if (keys.has(key)) denied();
    keys.add(key);
    canNest = !scalar;
    if (scalar && (/^["']/.test(scalar) && scalar.at(-1) !== scalar[0] || /:\s/.test(scalar))) denied();
    gate(key, scalar?.replace(/^(["'])(.*)\1$/, '$2'));
  }
  if (!count || canNest) denied();
}

export function planCommit(ctx) {
  const { input, reads, resource, meta } = ctx;
  const init = !!reads.project;
  const { files, deleteFiles = [] } = input;
  const branch = init ? resource.defaultBranch : reads.mr.source_branch;
  const sourceSha = reads.source?.commit.id;
  if (init) {
    if (reads.project.empty_repo !== true || input.defaultBranch && input.defaultBranch !== branch) return blocked;
  } else {
    if (!opened(ctx) || !permittedBranch(resource, branch) || reads.latest.commit.id !== sourceSha) return blocked;
    if (meta?.delegatedAutoApprove || resource.delegatedAutoApprove) {
      const mr = reads.mr;
      if (!resource.botId || mr.author?.id !== resource.botId || !branch.startsWith('detent/') ||
          mr.source_project_id !== resource.projectId || mr.head_pipeline?.sha !== sourceSha ||
          mr.head_pipeline.status !== 'failed') return blocked;
    }
    verifyNoGateWeakening(files, deleteFiles);
  }
  const paths = [...Object.keys(files), ...deleteFiles].sort();
  if (!paths.length || paths.length > 128 || new Set(paths).size !== paths.length) return blocked;
  const actions = paths.map(file_path => {
    const content = Object.hasOwn(files, file_path) ? files[file_path] : null;
    const existing = reads.files?.[file_path];
    if (!allowedPath(resource.allowedPaths, file_path) || content === null && (init || !existing) ||
        content !== null && (content.includes('\0') || !content.isWellFormed()) ||
        existing && !oid(existing.last_commit_id)) throw Error('INVALID_TREE');
    return { file_path, action: content === null ? 'delete' : existing ? 'update' : 'create',
      ...(content !== null && { content }), ...(existing && { last_commit_id: existing.last_commit_id }) };
  });
  return { version: sourceSha ?? 'empty', state: { branch, sourceSha, actions },
    payload: { sourceBranch: branch, sourceSha, ...(!init && input.mrIid !== undefined && { mrIid: input.mrIid }) },
    delegateReady: !init && !!(meta?.delegatedAutoApprove || resource.delegatedAutoApprove) };
}

export function reconcileCommit({ reads, state, meta }) {
  const commits = reads.commits ?? [reads.head.commit];
  const found = commits.filter(c => oid(c.id) && matches(c.message, meta) &&
    (!state.sourceSha || c.parent_ids?.[0] === state.sourceSha));
  return found.length === 1 ? { state: 'applied', output: { branch: state.branch, commitSha: found[0].id } } : unknown;
}
