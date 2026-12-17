import { expect, it, vi } from 'vitest';
import { GitLabObserver, gitlabMergeRequestTarget, gitlabOpsTarget, verifyNoGateWeakening, type Policy } from '../index.ts';
import { branch, gitPlan, isValidRepoPath } from '../connectors/git.ts';
import { bounds } from '../connectors/types.ts';
import { digest } from '../seal.ts';
import { native } from './native-fixture.ts';

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), M = 'd'.repeat(40);
const missing = () => new Response(null, { status: 404 });
const json = (v: unknown) => Response.json(v);
const live = { contract: 'detent-cas-v1', version: A, state: {}, stop: 'stop', stopVerified: true } as const;

it('preserves original digests, accepts explicit dotfiles, enforces byte, path, ref and count limits', () => {
  const rules = branch.parse({ base: 'main', paths: ['src/', '.gitlab-ci.yml', '.helmignore', '.github/workflows/'],
    allowedBranchPrefixes: ['team/'] });
  const files = { '.gitlab-ci.yml': 'x'.repeat(262144), '.helmignore': 'tmp', '.github/workflows/ci.yml': 'ci' };
  const treeDigest = digest({ base: A, files });
  const run = (input: object) => gitPlan(rules, { base: A, files, ...input }, live);
  expect(run({}).payload).toEqual({ base: A, files, treeDigest, createBranch: 'detent/' + treeDigest.slice(0, 20),
    openRequestAgainst: 'main', force: false, merge: false });
  for (const p of ['.git/config', 'src/.GiT/foo', './a', '../a', 'a//b', '/', 'a/', 'a\\b', 'x\0']) expect(isValidRepoPath(p)).toBe(false);
  for (const p of ['main', 'team/..', 'team/.bad', 'team/x.lock', 'team/x/', 'team/x@{']) expect(() => run({ branchName: p })).toThrow('INVALID_BRANCH_NAME');
  expect(() => run({ files: { 'src/x': '你'.repeat(90000) } })).toThrow();
  const many = Object.fromEntries(Array.from({ length: 128 }, (_, n) => ['src/' + n, 'x']));
  expect(run({ files: many }).units).toBe(1);
  expect(() => run({ files: many, deleteFiles: ['src/extra'] })).toThrow();
  expect(() => branch.parse({ base: 'main', paths: ['src/.git/'] })).toThrow();
});

it('preflights both deletion forms and reconciles a custom branch on the existing MR target', async () => {
  const mrs: object[] = [], actions: object[] = [];
  const f = native({ kind: 'git', base: 'main', paths: ['.helmignore', '.gitlab-ci.yml', 'src/'], allowedBranchPrefixes: ['team/'] },
    async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (init?.method === 'POST') {
        const data = JSON.parse(String(init.body));
        if (data.actions) actions.push(...data.actions);
        else mrs.push({ ...data, state: 'opened' });
        return json({});
      }
      if (path.endsWith('/merge_requests')) return json(mrs);
      if (path.endsWith('/main') || path.includes('/branches/') && mrs.length) return json({ commit: { id: A } });
      if (path.includes('/files/') && !path.endsWith('missing')) return json({ id: A });
      return missing();
    });
  const t = gitlabMergeRequestTarget({ ...f.options, projectId: 4 });
  const invalid = await f.request(t, { base: A, files: {}, deleteFiles: ['src/missing'] });
  await t.send(invalid);
  expect(await t.lookup(invalid.effectId)).toMatchObject({ result: 'stale' });
  const r = await f.request(t, { base: A, branchName: 'team/update', files: { '.helmignore': null, '.gitlab-ci.yml': 'ci' },
    deleteFiles: ['src/old'] });
  await t.send(r);
  expect(actions).toEqual([{ file_path: '.gitlab-ci.yml', action: 'update', content: 'ci' },
    { file_path: '.helmignore', action: 'delete' }, { file_path: 'src/old', action: 'delete' }]);
  expect(await t.lookup(r.effectId)).toMatchObject({ applied: 1 });
});

it('scopes multi-project reads, pages jobs, strips hook secrets and keeps redacted trace tails', async () => {
  const send = vi.fn<typeof fetch>(async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('PRIVATE-TOKEN')).toBe('private-key');
    if (pathname.endsWith('/members/all')) return json([{ id: 2 }]);
    if (pathname.endsWith('/hooks')) return json([{ id: 1, token: 'secret', url: 'https://hooks.example/a?secret=bad', push_events: true }]);
    if (pathname.endsWith('/jobs')) return searchParams.get('page') === '1'
      ? Response.json([{ status: 'success' }], { headers: { 'x-next-page': '2' } }) : json([{ status: 'failed' }]);
    if (pathname.endsWith('/trace')) return new Response('x'.repeat(512) + '\nTOKEN=should-hide\nprivate-key\nERROR-END');
    return json({ id: 1 });
  });
  const observer = new GitLabObserver({ baseUrl: 'https://git.example', readToken: 'private-key', level: 'internal',
    allowedProjects: [1, 'org/repo'] }, send);
  const limits = bounds.parse({ maxBytes: 128 });
  expect((await observer.read({ project: 1, operation: 'project' }, 'public', limits)).status).toBe('unauthorized');
  expect((await observer.read({ project: 3, operation: 'project' }, 'internal', limits)).status).toBe('unauthorized');
  expect(send).not.toHaveBeenCalled();
  const read = (operation: Parameters<typeof observer.read>[0]['operation']) =>
    observer.read({ project: 'org/repo', operation, pipelineId: 1, jobId: 1 }, 'internal', limits);
  expect((await read('project')).data).toEqual({ id: 1 });
  expect((await read('members')).data).toEqual([{ id: 2 }]);
  expect((await read('hooks')).data).toEqual([{ id: 1, url: 'https://hooks.example/a', push_events: true }]);
  expect((await read('pipeline_jobs')).data).toEqual([{ status: 'success' }, { status: 'failed' }]);
  const trace = await read('job_trace');
  expect(trace.truncated).toBe(true);
  expect(String(trace.data)).toMatch(/ERROR-END$/);
  expect(String(trace.data)).not.toMatch(/private-key|should-hide/);
  expect(Buffer.byteLength(String(trace.data))).toBeLessThanOrEqual(128);
});

it('rejects CI weakening and deleted test sources even through null file entries', () => {
  for (const body of ['allow_failure: true', 'job: {when: manual}', 'job: {"allow_failure": true}', null])
    expect(() => verifyNoGateWeakening({ '.gitlab-ci.yml': body })).toThrow('SELF_REPAIR_WEAKENS_GATE');
  for (const path of ['tests/a', 'pkg/__tests__/file.ts', 'x.spec.ts', 'lib/check_test.go', 'lib/test_unit.py'])
    expect(() => verifyNoGateWeakening({}, [path])).toThrow('SELF_REPAIR_WEAKENS_GATE');
  verifyNoGateWeakening({ '.gitlab-ci.yml': 'allow_failure: false', 'test/u.ts': 'new' });
});

type GitAction = Extract<Policy['action'], { kind: 'gitlab_ops' }>;
function fixture(op: GitAction['op']) {
  const state = { created: false, drop: false, merged: false, target: B, source: A, green: true, conflict: false,
    tag: false, release: false, branch: false, hook: undefined as undefined | object, note: '' };
  const writes: { path: string; method: string; body: Record<string, unknown> }[] = [];
  const f = native({ kind: 'gitlab_ops', op, projectId: 1, namespaceId: 5, namespacePath: 'group', path: 'repo',
    targetBranch: 'main', tagName: 'v1', mrIid: 7, allowedPaths: ['src/', '.gitlab-ci.yml', 'tests/'],
    webhookUrl: 'https://webhook.example' }, async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    const path = pathname.replace('/api/v4/projects', '').replace(/^\/1/, '');
    const method = init!.method!;
    expect(new Headers(init?.headers).get('PRIVATE-TOKEN')).toBe(method === 'GET' ? 'reader-key' : 'writer-key');
    expect(init?.redirect).toBe('error');
    if (method !== 'GET') {
      const body = JSON.parse(String(init?.body));
      writes.push({ path, method, body });
      if (!path) state.created = true;
      if (path.endsWith('/commits')) state.note = body.commit_message;
      if (path.includes('/hooks')) state.hook = { ...body, id: 20 };
      if (path.endsWith('/branches')) state.branch = true;
      if (path.endsWith('/tags')) state.tag = true;
      if (path.endsWith('/releases')) state.release = true;
      if (path.endsWith('/merge')) state.merged = true;
      if (state.drop) throw Error('lost reply');
      return json({ id: 1 });
    }
    if (path === '/group%2Frepo') return state.created ? json({ id: 1 }) : missing();
    if (!path) return json({ empty_repo: !state.note });
    if (path === '/hooks') return json(state.hook ? [state.hook] : []);
    if (path === '/merge_requests/7') return json({ source_branch: 'dev', target_branch: 'main', has_conflicts: state.conflict,
      sha: state.source, state: state.merged ? 'merged' : 'opened', merge_commit_sha: state.merged ? M : null });
    if (path.endsWith('/branches/main')) return json({ commit: { id: state.target, message: state.note } });
    if (path.endsWith('/branches/dev')) return json({ commit: { id: state.source } });
    if (path.endsWith('/branches/candidate')) return state.branch ? json({ commit: { id: B } }) : missing();
    if (path.endsWith('/commits/' + M)) return json({ id: M, parent_ids: [state.target, A] });
    if (path.endsWith('/commits/main')) return json({ id: B });
    if (path.includes('/files/')) return json({ last_commit_id: A });
    if (path.endsWith('/commits')) return json([{ message: state.note, parent_ids: [A] }]);
    if (path.endsWith('/tags/v1')) return state.tag ? json({ commit: { id: B } }) : missing();
    if (path.endsWith('/releases/v1')) return state.release ? json({ tag_name: 'v1' }) : missing();
    if (path === '/pipelines') return json([{ id: 2, sha: A, status: 'success' }]);
    if (path === '/pipelines/2/jobs') return searchParams.get('page') === '1'
      ? json(Array.from({ length: 100 }, () => ({ status: 'success' })))
      : json([{ status: state.green ? 'success' : 'failed' }, { status: 'failed', allow_failure: true }]);
    throw Error('unexpected ' + path);
  });
  const create = () => gitlabOpsTarget({ ...f.options, webhookSecret: 'webhook-secret' });
  return { ...f, create, state, writes, target: create() };
}

it('discovers a project after a lost POST response without creating twice', async () => {
  const f = fixture('create_project');
  const r = await f.request(f.target);
  f.state.drop = true;
  await expect(f.target.send(r)).rejects.toThrow('SEND_UNCERTAIN');
  await f.create().send(r);
  expect(await f.create().lookup(r.effectId)).toEqual({ effectId: r.effectId, requestDigest: digest(r), applied: 1, result: 'applied' });
  expect(f.writes).toHaveLength(1);
  expect(f.writes[0].body).toMatchObject({ path: 'repo', namespace_id: 5 });
});

it.each(['init_empty_repo', 'append_commit_cas'] as const)('checks the frozen commit and trailers for %s', async op => {
  const f = fixture(op);
  const r = await f.request(f.target, { files: { 'src/code': 'fix' } });
  if (op === 'append_commit_cas') {
    await expect(f.request(f.target, { files: { 'tests/code': null } })).rejects.toThrow('SELF_REPAIR_WEAKENS_GATE');
    await expect(f.request(f.target, { files: { '.gitlab-ci.yml': 'allow_failure: true' } })).rejects.toThrow('SELF_REPAIR_WEAKENS_GATE');
  }
  await f.target.send(r);
  expect(f.writes[0].body.start_sha).toBe(op === 'init_empty_repo' ? undefined : A);
  expect(f.state.note).toContain('detent-effect: ' + r.effectId);
  expect(await f.create().lookup(r.effectId)).toMatchObject({ applied: 1 });
  f.state.note = f.state.note.replace(digest(r), M);
  expect(await f.target.lookup(r.effectId)).toBeUndefined();
});

it.each([true, false])('configures and verifies all webhook event flags with existing=%s', async exists => {
  const f = fixture('configure_webhook');
  if (exists) f.state.hook = { id: 20, url: 'https://webhook.example' };
  const r = await f.request(f.target);
  expect(JSON.stringify(r)).not.toContain('webhook-secret');
  await f.target.send(r);
  expect(f.writes[0]).toMatchObject({ method: exists ? 'PUT' : 'POST', body: { token: 'webhook-secret', pipeline_events: true } });
  expect(await f.target.lookup(r.effectId)).toMatchObject({ applied: 1 });
  Object.assign(f.state.hook!, { issues_events: false });
  expect(await f.target.lookup(r.effectId)).toBeUndefined();
});

it('pins the new branch to a full parent SHA', async () => {
  const f = fixture('create_branch');
  const r = await f.request(f.target, { branch: 'candidate' });
  await f.target.send(r);
  expect(f.writes[0].body).toEqual({ branch: 'candidate', ref: B });
  expect(await f.target.lookup(r.effectId)).toMatchObject({ applied: 1 });
});

it.each([true, false])('confirms both tag and release, skipping existing tag=%s', async exists => {
  const f = fixture('create_tag_and_release');
  f.state.tag = exists;
  const r = await f.request(f.target, { description: 'changes' });
  await f.target.send(r);
  expect(f.writes).toHaveLength(exists ? 1 : 2);
  expect(await f.target.lookup(r.effectId)).toMatchObject({ applied: 1 });
  f.state.tag = false;
  expect(await f.target.lookup(r.effectId)).toBeUndefined();
});

it.each([B, C])('checks shared merge first parent %s after a source-pinned PUT', async parent => {
  const f = fixture('merge_mr');
  const r = await f.request(f.target, { removeSourceBranch: true });
  expect(r.expectedVersion).toBe(A + ':' + B);
  await f.target.send(r);
  expect(f.writes).toEqual([{ path: '/merge_requests/7/merge', method: 'PUT', body: { sha: A, should_remove_source_branch: true } }]);
  f.state.target = parent;
  expect(await f.create().lookup(r.effectId)).toEqual({ effectId: r.effectId, requestDigest: digest(r), applied: 1, result: 'applied',
    ...(parent === C && { detail: 'CONCURRENT_TARGET_ADVANCE:' + C }) });
});

it.each(['red', 'drift', 'conflict', 'source'])('sends no merge on %s', async mode => {
  const f = fixture('merge_mr');
  f.state.green = mode !== 'red';
  f.state.conflict = mode === 'conflict';
  const r = await f.request(f.target);
  if (mode === 'drift') f.state.target = C;
  if (mode === 'source') f.state.source = C;
  await f.target.send(r);
  expect(f.writes).toEqual([]);
  expect(await f.target.lookup(r.effectId)).toMatchObject({ result: 'stale', applied: 0 });
});

it('exposes observe_gitlab over MCP only to the permitted audience and project', async () => {
  const { createObserve } = await import('../index.ts');
  const { using, identity } = await import('./fixture.ts');
  const { listen } = await import('../server.ts');
  const git = using(await listen(async (req, res) => {
    expect(req.url).toBe('/api/v4/projects/1');
    expect(req.headers['private-token']).toBe('reader-key');
    res.end(JSON.stringify({ id: 1 }));
  }));
  const gateway = using(await createObserve({ gitlab: { baseUrl: git.url, readToken: 'reader-key', level: 'internal', allowedProjects: [1] },
    jumpserver: { apiVersion: 'v4', level: 'internal', baseUrl: git.url, accessKeyId: 'key', accessKeySecret: 'secret' } }, async () => true));
  expect(gateway.capabilities('internal')).toMatchObject({ gitlab: true, jumpserver: true });
  expect(gateway.capabilities('public')).toMatchObject({ gitlab: false, jumpserver: false });
  const grant = gateway.issue({ ...identity, sessionId: 'test', expiresAt: Date.now() + 5000 });
  const read = async (project: number) => {
    const result = await (await fetch(gateway.url + '/mcp', { method: 'POST', headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + grant.token },
      body: JSON.stringify({ jsonrpc: '2.0', id: project, method: 'tools/call',
        params: { name: 'observe_gitlab', arguments: { operation: 'project', project } } }) })).json();
    return JSON.parse(result.result.content[0].text);
  };
  expect(await read(1)).toMatchObject({ status: 'ok', data: { id: 1 } });
  expect(await read(2)).toMatchObject({ status: 'unauthorized' });
});

it('leaves the source branch untouched on MR drift during repair', async () => {
  const f = fixture('append_commit_cas');
  const r = await f.request(f.target, { files: { 'src/code': 'fix' } });
  f.state.source = C;
  await f.target.send(r);
  expect(f.writes).toHaveLength(0);
  expect(await f.target.lookup(r.effectId)).toMatchObject({ result: 'stale' });
});
