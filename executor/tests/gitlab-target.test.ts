import { createHash } from 'node:crypto';
import { socketFree } from './offline.ts';
import { chmodSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { gitlabMergeRequestTarget } from '../../channels/gitlab/target.ts';
import { collectWorkspaceProposal } from '../../colleague/engineering/proposal.ts';
import type { Dispatch, Target } from '../index.ts';
import { native } from './native-fixture.ts';
import { branch, gitPlan, isValidRepoPath } from '../connectors/git.ts';
import { plan } from '../connectors/registry.ts';
import { snapshot } from '../connectors/target.ts';
import { ArtifactStore } from '../artifact-store.ts';
import { digest } from '../seal.ts';
import { gitlab, policy } from './hub-fixture.ts';
import { scratch } from './delivery-fixture.ts';

socketFree();

async function request(target: Target, epoch = 1, body = 'sample'): Promise<Dispatch> {
  const live = await target.read();
  const { target: name, resourceScope, operation } = policy;
  const { payload, units } = plan(policy, { base: live.version, files: { 'projects/x.yml': body } }, live);
  return { target: name, resourceScope, operation, payload, units, authorizedAt: Date.now(), fencingEpoch: epoch,
    protectionEpoch: 0, expiresAt: new Date(Date.now() + 60000).toISOString(), expectedVersion: live.version,
    baselineDigest: snapshot(live), effectId: digest([resourceScope, name, operation, live.version, digest(payload)]) };
}

it.each(['early', 'during', 'hold', 'tamper'])('persists zero-effect proof across restart on %s', async mode => {
  const f = await gitlab('scope');
  const t = gitlabMergeRequestTarget(f.options);
  const r = await request(t);
  if (mode === 'early') f.state.base = 'b'.repeat(40);
  if (mode === 'during') f.state.drift = true;
  if (mode === 'hold') {
    f.state.held = true;
    await expect(t.read()).rejects.toThrow('PROTECTION_HELD');
  }
  if (mode === 'tamper') Object.assign(r.payload!, { force: true });
  await t.send(r);
  const reboot = gitlabMergeRequestTarget(f.options);
  expect(await reboot.lookup(r.effectId)).toEqual({ effectId: r.effectId, requestDigest: digest(r), result: 'stale', applied: 0 });
  f.state.base = f.sha;
  f.state.held = false;
  await reboot.send(r);
  expect(f.git('branch', '--list', 'detent/*')).toBe('');
  expect(f.calls.some(c => c.startsWith('POST'))).toBe(false);
  expect(f.mr).toHaveLength(0);
});

it('checks a new project hold again before opening a role-scoped MR', async () => {
  const f = await gitlab('parent hold');
  const resourceScope = 'svc:helm';
  const target = gitlabMergeRequestTarget({ ...f.options, policy: { ...policy, resourceScope },
    stop: { async assertNotHeld(scope) {
      if (scope === 'svc' && f.state.commits) throw Error('PROTECTION_HELD');
      return 0;
    } },
  });
  const r = await request(target);
  const effectId = digest([resourceScope, r.target, r.operation, r.expectedVersion, digest(r.payload)]);
  await expect(target.send({ ...r, resourceScope, effectId })).rejects.toThrow('MR_BLOCKED');
  expect(f.state).toMatchObject({ commits: 1, writes: 0 });
  expect(f.mr).toHaveLength(0);
});

it('serializes sends and persists a monotonic signed fence independently of visible MRs', async () => {
  const f = await gitlab('epoch');
  const t = gitlabMergeRequestTarget(f.options);
  const r = await request(t, 5);
  const old = await request(t, 4, 'stale');
  await Promise.all([t.send(r), gitlabMergeRequestTarget(f.options).send(r)]);
  expect(f.state).toMatchObject({ commits: 1, writes: 1, wrongAuth: 0 });
  expect(await t.healthy(r.effectId, Date.now() + 60000)).toBe(false);
  expect(await t.healthy(r.effectId)).toBe(true);
  f.mr.length = 0;
  expect(await t.healthy(r.effectId)).toBe(false);
  const restart = gitlabMergeRequestTarget(f.options);
  await restart.send(old);
  expect(await restart.lookup(old.effectId)).toMatchObject({ result: 'stale', applied: 0 });
  const file = join(f.options.stateDir, digest(policy.resourceScope) + '.fence');
  expect(readFileSync(file, 'utf8').endsWith('\n5')).toBe(true);
  chmodSync(file, 0o600);
  writeFileSync(file, 'invalid');
  await expect(restart.send(await request(t, 6, 'next'))).rejects.toThrow('SEAL_MISMATCH');
  expect(f.state.commits).toBe(1);
});

it('recovers only the MR for a proven commit and never writes from lookup, including after merge', async () => {
  const f = await gitlab('lost response');
  const target = gitlabMergeRequestTarget(f.options);
  const r = await request(target);
  f.state.drop = true;
  await expect(target.send(r)).rejects.toThrow('SEND_UNCERTAIN');
  expect(f.state).toMatchObject({ commits: 1, writes: 0 });
  const restart = gitlabMergeRequestTarget(f.options);
  const start = f.calls.length;
  expect(await restart.lookup(r.effectId)).toBeUndefined();
  expect(f.calls.slice(start).every(c => c.startsWith('GET'))).toBe(true);
  await restart.send(r);
  await restart.send(r);
  expect(f.state).toMatchObject({ commits: 1, writes: 1, wrongAuth: 0 });
  expect(await restart.lookup(r.effectId)).toEqual({ applied: 1, result: 'applied', effectId: r.effectId, requestDigest: digest(r) });
  f.merge();
  expect(await restart.lookup(r.effectId)).toMatchObject({ applied: 1 });
  expect(await restart.healthy(r.effectId)).toBe(true);
  const contents = readdirSync(f.options.stateDir).map(file => readFileSync(join(f.options.stateDir, file), 'utf8'));
  const wire = JSON.stringify([contents, f.mr, f.actions, await restart.lookup(r.effectId)]);
  for (const secret of f.secrets) expect(wire).not.toContain(secret);
});

it('refuses a substituted branch after uncertain commit and protects target credentials and URLs', async () => {
  const f = await gitlab('conflict');
  const t = gitlabMergeRequestTarget(f.options);
  const r = await request(t);
  f.state.drop = true;
  await expect(t.send(r)).rejects.toThrow('SEND_UNCERTAIN');
  f.git('branch', '-f', (r.payload as { createBranch: string }).createBranch, f.sha);
  await expect(t.send(r)).rejects.toThrow('BRANCH_CONFLICT');
  expect(f.mr).toHaveLength(0);
  for (const patch of [{ baseUrl: 'http://external.example' }, { projectId: 0 }, { signingKey: 'short' },
    { writeToken: f.options.readToken }, { baseUrl: 'https://user:pw@host' }, { baseUrl: 'https://host?x' }])
    expect(() => gitlabMergeRequestTarget({ ...f.options, ...patch })).toThrow();
  const unsafe = gitlabMergeRequestTarget({ ...f.options, fetch: async () => { throw Error(f.options.readToken); } });
  await expect(unsafe.read()).rejects.toThrow('GITLAB_READ_FAILED');
});

it('confirms both trailers, sorts the action list and pins updates to the frozen parent', async () => {
  const f = await gitlab('updates');
  const expanded = { ...policy, action: { kind: 'git' as const, base: 'main', paths: ['projects/', 'README.md'] } };
  const target = gitlabMergeRequestTarget({ ...f.options, policy: expanded });
  const live = await target.read();
  const r = await request(target);
  const { payload } = plan(expanded, { base: f.sha, files: { 'projects/x.yml': 'http: []', 'README.md': 'revised' } }, live);
  const effectId = digest([r.resourceScope, r.target, r.operation, f.sha, digest(payload)]);
  const change = { ...r, payload, effectId };
  await target.send(change);
  expect(f.mr[0].title).toBe('chore(propose): update README.md, projects/x.yml');
  expect(f.mr[0].description).toContain('变更操作：`propose`\n变更文件：`README.md`、`projects/x.yml`\n\ndetent-effect: ');
  expect(f.actions.map(a => [a.action, a.file_path])).toEqual([['update', 'README.md'], ['create', 'projects/x.yml']]);
  expect(f.git('rev-parse', f.mr[0].source_branch + '^')).toBe(f.sha);
  expect(f.git('rev-parse', 'main')).toBe(f.sha);
  f.mr[0].description = f.mr[0].description.replace(digest(change), 'b'.repeat(64));
  expect(await target.healthy(effectId)).toBe(false);
  await expect(target.lookup(effectId)).rejects.toThrow('MR_CONFLICT');
});

const A = 'a'.repeat(40);
const missing = () => new Response(null, { status: 404 });
const json = (v: unknown) => Response.json(v);
const live = { contract: 'detent-cas-v1', version: A, state: {}, stop: 'stop', stopVerified: true } as const;

it('sends sorted executable, non-executable and binary commit actions from the frozen plan', async () => {
  const f = await gitlab('binary commit');
  const artifactStore = new ArtifactStore(scratch());
  const bytes = Buffer.from([0, 255, 1, 2]), artifact = Buffer.from([3, 0, 4]);
  const ref = artifactStore.put(artifact, 'ops');
  const expanded = { ...policy, action: { kind: 'git' as const, base: 'main', paths: ['**'] } };
  const t = gitlabMergeRequestTarget({ ...f.options, policy: expanded, artifactStore, artifactDomain: 'ops' });
  const script = '#!/bin/sh\nexit 0\n';
  const { payload } = plan(expanded, { base: f.sha, files: { 'scripts/run.sh': script, 'README.md': 'updated' },
    fileModes: { 'scripts/run.sh': '100755', 'README.md': '100644' },
    binaryFiles: {
      'assets/icon.bin': { encoding: 'base64', mode: '100644', size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'), content: bytes.toString('base64') },
      'assets/tool.bin': { encoding: 'artifact', mode: '100755', size: ref.bytes, sha256: ref.sha256, artifactId: ref.sha256 },
    } }, await t.read());
  const r = await request(t);
  const effectId = digest([r.resourceScope, r.target, r.operation, f.sha, digest(payload)]);
  await t.send({ ...r, payload, effectId });
  expect(await t.lookup(effectId)).toMatchObject({ result: 'applied', applied: 1 });
  expect(f.actions).toEqual([
    { action: 'update', file_path: 'README.md', content: 'updated', execute_filemode: false },
    { action: 'create', file_path: 'assets/icon.bin', encoding: 'base64', content: bytes.toString('base64'), execute_filemode: false },
    { action: 'create', file_path: 'assets/tool.bin', encoding: 'base64', content: artifact.toString('base64'), execute_filemode: true },
    { action: 'create', file_path: 'scripts/run.sh', content: script, execute_filemode: true },
  ]);
});

it('refuses missing, wrong-domain, mismatched and secret-bearing binary data before any POST', async () => {
  const posts: string[] = [];
  const f = native({ kind: 'git', base: 'main', paths: ['**'] }, async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === 'POST') posts.push(path);
    if (path.endsWith('/main')) return json({ commit: { id: A } });
    return path.endsWith('/merge_requests') ? json([]) : missing();
  });
  const artifactStore = new ArtifactStore(scratch());
  const bytes = Buffer.from('\0' + f.options.writeToken);
  const ref = artifactStore.put(bytes, 'ops');
  const artifact = { encoding: 'artifact', mode: '100755', size: ref.bytes, sha256: ref.sha256, artifactId: ref.sha256 };
  const safe = artifactStore.put(Buffer.from([0, 1]), 'ops');
  const clean = { ...artifact, size: safe.bytes, sha256: safe.sha256, artifactId: safe.sha256 };
  for (const [entry, store, domain] of [
    [clean, undefined, 'ops'], [clean, artifactStore, 'elsewhere'], [{ ...clean, size: 3 }, artifactStore, 'ops'],
    [artifact, artifactStore, 'ops'], [{ encoding: 'base64', mode: '100644', size: bytes.length,
      sha256: ref.sha256, content: bytes.toString('base64') }, undefined, 'ops'],
  ] as const) {
    const t = gitlabMergeRequestTarget({ ...f.options, projectId: 4, stateDir: scratch(), artifactStore: store, artifactDomain: domain });
    const r = await f.request(t, { base: A, files: {}, binaryFiles: { 'data.bin': entry } });
    await t.send(r);
    expect(await t.lookup(r.effectId)).toMatchObject({ result: 'stale', applied: 0 });
  }
  expect(posts).toEqual([]);
});

it('validates semantic MR fields without changing the tree or including blank metadata', () => {
  const rules = branch.parse({ base: 'main', paths: ['src/'] });
  const run = (fields: object) => gitPlan(rules, { base: A, files: { 'src/config': 'x' }, ...fields }, live).payload;
  expect(run({ title: '  ', summary: '\r\n' })).toEqual(run({}));
  expect(run({ title: '  Fix\r\nconfig  ', summary: '  first\r\nsecond\n' }))
    .toEqual({ ...run({}) as object, title: 'Fix config', summary: 'first\nsecond' });
  for (const title of ['a\tb', 'a\0b', 'a\u007fb', 'x'.repeat(121)])
    expect(() => run({ title })).toThrow('INVALID_MR_TITLE');
  for (const summary of ['a\0b', 'x'.repeat(2001), 'detent-effect: fake', 'x\r\ndetent-request: fake', 'x\n detent-fence: 9'])
    expect(() => run({ summary })).toThrow('INVALID_MR_SUMMARY');
});

it('keeps workspace MR metadata and authenticates commit and request trailers across restarts', async () => {
  const f = await gitlab('semantic MR');
  const target = gitlabMergeRequestTarget(f.options);
  const title = '修正批处理上限', summary = '修复边界条件。\n已验证上下界。';
  const candidate = collectWorkspaceProposal({ operation: policy.operation, base: f.sha, files: { 'projects/x.yml': 'limit: 5' },
    title: ' ' + title + ' ', summary: '\n' + summary + '\n' });
  expect(candidate).toMatchObject({ title, summary });
  const { payload } = plan(policy, candidate, await target.read());
  const requestBase = await request(target, 5);
  const effectId = digest([policy.resourceScope, policy.target, policy.operation, f.sha, digest(payload)]);
  const change = { ...requestBase, payload, effectId };
  const suffix = '\n\ndetent-effect: ' + effectId + '\ndetent-request: ' + digest(change) + '\ndetent-fence: 5';
  f.state.drop = true;
  await expect(target.send(change)).rejects.toThrow('SEND_UNCERTAIN');
  const restart = gitlabMergeRequestTarget(f.options);
  expect(await restart.lookup(effectId)).toBeUndefined();
  await restart.send(change);
  expect(f.mr[0]).toMatchObject({ title, description: summary + suffix });
  expect(f.git('show', '-s', '--format=%B', f.mr[0].source_branch)).toBe(title + suffix);
  const fresh = gitlabMergeRequestTarget({ ...f.options, stateDir: scratch() });
  expect(await fresh.lookup(effectId)).toEqual({ applied: 1, result: 'applied', effectId, requestDigest: digest(change) });
  expect(await fresh.healthy(effectId)).toBe(true);
  const old = await request(fresh, 4, 'older');
  await fresh.send(old);
  expect(await fresh.lookup(old.effectId)).toMatchObject({ result: 'stale', applied: 0 });
  expect(f.state).toMatchObject({ commits: 1, writes: 1, wrongAuth: 0 });
});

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
  expect(() => run({ files: { 'src/x': '你'.repeat(700000) } })).toThrow();
  const many = Object.fromEntries(Array.from({ length: 512 }, (_, n) => ['src/' + n, 'x']));
  expect(run({ files: many }).units).toBe(1);
  expect(() => run({ files: many, deleteFiles: ['src/extra'] })).toThrow();
  expect(() => branch.parse({ base: 'main', paths: ['src/.git/'] })).toThrow();
  // Directory grants now permit ordinary dotfiles while still blocking .git and traversal.
  const dot = run({ files: { 'src/.env.example': 'K=V' } });
  expect(dot.payload).toMatchObject({ files: { 'src/.env.example': 'K=V' } });
  expect(() => run({ files: { 'src/.git/config': 'x' } })).toThrow('INVALID_TREE');
  expect(() => run({ files: { 'src/../escape': 'x' } })).toThrow('INVALID_TREE');
  // fileModes and binaryFiles validation
  const binBytes = Buffer.from([0, 1, 2, 255]);
  const binSha = createHash('sha256').update(binBytes).digest('hex');
  const binPlan = run({
    files: { 'src/run.sh': '#!/bin/sh\necho ok\n' },
    fileModes: { 'src/run.sh': '100755' },
    binaryFiles: {
      'src/data.bin': { encoding: 'base64', mode: '100644', size: binBytes.byteLength, sha256: binSha, content: binBytes.toString('base64') },
      'src/blob.bin': { encoding: 'artifact', mode: '100755', size: 1024, sha256: 'b'.repeat(64), artifactId: 'art-123' },
    },
  });
  expect(binPlan.payload).toMatchObject({
    fileModes: { 'src/run.sh': '100755' },
    binaryFiles: {
      'src/data.bin': { encoding: 'base64', size: 4, sha256: binSha },
      'src/blob.bin': { encoding: 'artifact', artifactId: 'art-123' },
    },
  });
  expect(() => run({ files: { 'src/a.txt': 'ok' }, fileModes: { 'src/missing.txt': '100755' } })).toThrow('INVALID_TREE');
  expect(() => run({
    files: {},
    binaryFiles: { 'src/bad.bin': { encoding: 'base64', mode: '100644', size: 4, sha256: '0'.repeat(64), content: binBytes.toString('base64') } },
  })).toThrow('INVALID_TREE');
  expect(() => run({
    files: {},
    binaryFiles: { 'src/bad.bin': { encoding: 'base64', mode: '100644', size: 4, sha256: binSha, content: 'not!base64' } },
  })).toThrow('INVALID_TREE');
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

it('neutralizes GitLab quick actions, mentions, HTML and external images in MR titles and summaries', async () => {
  const f = await gitlab('mr-sanitize');
  const target = gitlabMergeRequestTarget(f.options);
  const { payload } = plan(policy, {
    base: f.sha,
    files: { 'projects/x.yml': 'limit: 9' },
    title: '/merge @ops <script>x</script>',
    summary: '/approve\n> /assign @team\n![img](https://evil.example/a.png)\n<details>hi</details>',
  }, await target.read());
  const requestBase = await request(target, 1);
  const effectId = digest([policy.resourceScope, policy.target, policy.operation, f.sha, digest(payload)]);
  await target.send({ ...requestBase, payload, effectId });
  const desc = f.mr[0].description;
  expect(f.mr[0].title).not.toMatch(/^\/|@|<script/);
  expect(desc).not.toMatch(/(?:^|\n)\s*\/(?:approve|assign)|@team|!\[img\]|<details|https:\/\/evil\.example/);
  expect(desc).toContain('detent-effect: ' + effectId);
});
