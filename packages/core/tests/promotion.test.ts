import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { bareProjects } from './bare-projects.js';
import { InMemoryDetentRepository } from './memory-repository.js';
import { loadConfig } from '../src/config.js';
import { GitLabClient } from '../src/gitlab/client.js';
import { PromotionController } from '../src/orchestrator/promotion-controller.js';
import { InteractionGateway } from '../src/orchestrator/interaction-gateway.js';
import { PromotionGit } from '../src/orchestrator/promotion-git.js';
import { validateUnits, type Original, type Promotion } from '../src/orchestrator/promotion-model.js';
import { EphemeralSandbox, git } from '../src/workspace/ephemeral-sandbox.js';

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'promotion-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const client = await bareProjects(root);
  const repo = new InMemoryDetentRepository();
  const host = new EphemeralSandbox(loadConfig({ EPHEMERAL_ROOT: root }), repo, client);
  const s = await repo.getOrCreateSession(1, 72, 'batch');
  const sandbox = await host.prepareTurnSandbox(s);
  const url = (await client.getProject(2)).http_url_to_repo;
  const work = new PromotionGit(host, sandbox, join(sandbox.workspaceRoot, 'projects/promotion'), url, new AbortController().signal);
  await work.clone();
  const base = await work.head('main');
  await work.local('checkout', '--detach', base);
  const edit = async (content: string, message: string) => {
    await writeFile(join(work.dir, 'tracked'), content);
    await work.local('add', 'tracked');
    await work.local('commit', '--author=Original <original@example.test>', '-m', message);
    return work.local('rev-parse', 'HEAD');
  };
  const original = await edit('raedy', '[detent:sync] human change');
  await work.push('develop', '');
  const commits = await work.originals(base, original, new Set());
  const initialHead = await work.pick(base, [original]);
  expect(await work.local('log', '-1', '--format=%ae %B')).toContain('original@example.test');
  expect(await work.local('log', '-1', '--format=%B')).toContain('(cherry picked from commit ' + original + ')');
  const meta: Promotion = { source: 'develop', originals: commits, initialHead, head: initialHead, attempts: 0 };
  return { work, base, edit, original, meta, repo, s, root };
}

it.each([true, false])('syncs only when both conflicting blobs are accounted for (clean source %s)', async clean => {
  const { work, base, edit, meta, original } = await workspace();
  await work.local('checkout', '--detach', base);
  const accepted = await edit('ready', 'squashed change');
  await work.push('main', base);
  await work.local('checkout', '--detach', original);
  const tip = clean ? original : await edit('new human behavior', 'follow-up');
  if (!clean) await work.push('develop', original);
  const saved = async (sha: string) => { meta.maintenanceSha = sha; };
  const conflict = await work.reconcile('merged', meta, 4, 'main', accepted, saved);
  const after = await work.refresh('develop');
  if (clean) {
    expect(conflict).toBeUndefined();
    expect(await work.local('show', '-s', '--format=%P', after)).toBe(original + ' ' + accepted);
    expect(await work.local('show', after + ':tracked')).toBe('ready');
    await work.reconcile('merged', meta, 4, 'main', accepted, saved);
    expect(await work.remoteHead('develop')).toBe(after);
  } else {
    expect(conflict).toContain('tracked');
    expect(after).toBe(tip);
  }
});

it('reverts multiple originals newest first and recognizes a previously published revert after restart', async () => {
  const { work, meta, edit, base, original } = await workspace();
  await work.local('checkout', '--detach', original);
  const follow = await edit('another typo', 'follow up');
  await work.push('develop', original);
  meta.originals = await work.originals(base, follow, new Set());
  const save = async (sha: string) => { meta.maintenanceSha = sha; };
  await work.reconcile('closed', meta, 4, 'main', '', save);
  const after = await work.refresh('develop');
  expect(await work.local('show', '-s', '--format=%P', after)).toBe(follow);
  expect(await work.local('show', after + ':tracked')).toBe('before');
  expect(await work.local('show', '-s', '--format=%s', after)).toContain('[detent:revert]');
  await work.reconcile('closed', structuredClone(meta), 4, 'main', '', save);
  expect(await work.remoteHead('develop')).toBe(after);
});

it('rejects missing, reordered or invented original SHAs before publishing', () => {
  const a = '1'.repeat(40), b = '2'.repeat(40);
  const originals = [a,b].map(sha => ({ sha } as Original));
  const unit = { action: 'create' as const, slug: 'sample', title: 'Sample', primaryAuthor: 'dev' };
  for (const shas of [[a], [b,a], [a,a,b], [a,b,'3'.repeat(40)]])
    expect(() => validateUnits([{ ...unit, commitShas: shas }], originals, [])).toThrow();
});

it.each([false, true])('checks legacy MR provenance before deciding whether its source is covered (forged trailer %s)', async forged => {
  const { root, work, repo, base, original, edit, meta } = await workspace();
  const branch = 'detent/promote/old';
  const sha = forged ? await edit('different change', 'old pick\n\n(cherry picked from commit ' + original + ')') : meta.head;
  await work.push(branch, '');
  await work.local('push', 'origin', 'HEAD:refs/merge-requests/8/head');
  const owner = await repo.getOrCreateSession(1, 80, 'old batch', 'push:2:develop:branch::promote');
  await repo.upsertMergeRequest({ sessionId: owner.id, worktreeId: null, targetProjectId: 2, targetProjectPath: 'org/repo2',
    mrIid: 8, mrTitle: 'old', mrWebUrl: 'https://git.test/8', sourceBranch: branch, targetBranch: 'main', mrState: 'opened',
    latestPipelineId: null, latestPipelineStatus: null });
  const notes: string[] = [];
  const config = loadConfig({ EPHEMERAL_ROOT: root, WATCHDOG_MAX_RECOVERIES: '0' });
  class LocalGitLab extends GitLabClient { override buildAuthenticatedCloneUrl(url: string) { return url; } }
  const gl = new LocalGitLab(config, async (request, init) => {
    const path = new URL(String(request)).pathname.replace('/api/v4', '');
    if (path === '/user') return Response.json({ id: 11, username: 'bot' });
    if (/^\/projects\/[12]$/.test(path)) return Response.json({ id: Number(path.at(-1)), path_with_namespace: 'org/repo' + path.at(-1),
      http_url_to_repo: 'file://' + root + '/' + path.at(-1) + '.git', default_branch: 'main' });
    if (path.endsWith('/merge_requests/8')) return Response.json({ iid: 8, state: 'opened', sha,
      source_project_id: 2, target_project_id: 2, source_branch: branch, target_branch: 'main', author: { id: 11, username: 'bot' },
      diff_refs: { base_sha: base, head_sha: sha } });
    if (path.includes('/repository/files/')) return new Response(null, { status: 404 });
    if (path.endsWith('/notes')) {
      notes.push(JSON.parse(String(init?.body)).body);
      return Response.json({ id: notes.length });
    }
    throw Error('Unexpected GitLab resource ' + path);
  });
  await gl.initBotIdentity();
  const controller = new PromotionController(config, repo, gl, { run: async () => { throw Error('unexpected split'); } }, new InteractionGateway(config, repo));
  await controller.ingest({ eventId: 'first after upgrade', kind: 'push', project: { id: 2 }, ref: 'develop', actor: { id: 7 }, raw: {}, summary: 'develop' }, 0);
  await controller.scan();
  await controller.drain();
  const [row] = await repo.listSessionMergeRequests(owner.id);
  if (forged) {
    expect(row.promotion).toBeFalsy();
    expect(notes.join('\n')).toContain('晋级重试已用尽');
    expect(await repo.getSession(owner.id)).toMatchObject({ status: 'FAILED', promotionDueAt: null });
  } else {
    expect(row.promotion?.originals.map(c => c.sha)).toEqual([original]);
    expect(notes.join('\n')).toContain(row.mrWebUrl);
    expect((await repo.getSession(owner.id))?.promotionBatch?.lastTip).toBe(original);
  }
  expect(await work.remoteHead(branch)).toBe(sha);
});

it('keeps the debounce deadline and deduplication across worker lifetimes and closes only an empty inbox', async () => {
  const repo = new InMemoryDetentRepository();
  const s = await repo.getOrCreateSession(1, 7, 'batch', 'push:2:develop:branch::promote');
  const input = { sessionId: s.id, eventId: 'first', sourceKind: 'push', content: 'develop' };
  const batch = { project: 2, source: 'develop', target: 'main' };
  const event = { eventId: input.eventId, kind: 'push', project: { id: 2 }, ref: 'develop', summary: 'develop', raw: {} };
  expect(await repo.receivePush(event)).toBe(true);
  expect(await repo.receivePush(event)).toBe(false);
  expect((await repo.listDuePushes()).map(p => p.event)).toEqual([event]);
  expect(await repo.claimPush(event.eventId, new Date(Date.now() + 30000))).toBe(true);
  await repo.enqueuePromotion(input, batch, 60);
  expect(await repo.listDuePushes()).toEqual([]);
  expect(await repo.listDuePromotions()).toEqual([]);
  await repo.acquireSessionLease(s.id, 'worker', 5);
  expect(await repo.completePromotionBatch(s.id, 'worker')).toBe(false);
  expect(await repo.enqueuePromotion(input, batch, 0)).toBe('duplicate');
  expect(await repo.drainSessionInbox(s.id, 'worker')).toHaveLength(1);
  await repo.receivePush({ ...event, eventId: 'later' });
  expect(await repo.completePromotionBatch(s.id, 'worker')).toBe(false);
  const lease = new Date(Date.now() + 30000);
  await repo.claimPush('later', lease);
  await repo.finishPush('later', lease);
  expect(await repo.completePromotionBatch(s.id, 'worker')).toBe(true);
  const repeated = await repo.getOrCreateActiveIssue(1, s.sourceKey!, async () => { throw Error('unexpected new board'); }, 'first');
  expect(repeated.id).toBe(s.id);
});

it('caps an out-of-order push batch from its earliest receipt', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  try {
    const repo = new InMemoryDetentRepository();
    const s = await repo.getOrCreateSession(1, 7, 'batch');
    const event = { eventId: 'A', kind: 'push', project: { id: 2 }, ref: 'develop', summary: 'change', raw: {} };
    await repo.receivePush(event);
    vi.setSystemTime(181000);
    await repo.receivePush({ ...event, eventId: 'B' });
    for (const eventId of ['B', 'A']) await repo.enqueuePromotion({ sessionId: s.id, sourceKind: 'push', eventId, content: 'change' },
      { project: 2, source: 'develop', target: 'main' }, 60);
    expect(await repo.listDuePromotions()).toMatchObject([{ id: s.id, promotionDueAt: new Date(181000) }]);
  } finally { vi.useRealTimers(); }
});

it('includes the earliest promotion deadline when more than fifty resources are due', async () => {
  const repo = new InMemoryDetentRepository();
  const now = Date.now();
  for (let iid = 1; iid <= 51; iid++) {
    const session = await repo.getOrCreateMrSession(2, iid, 'due');
    await repo.updateSessionState(session.id, { promotionDueAt: new Date(now - iid * 1000) });
  }
  const due = await repo.listDuePromotions();
  expect(due).toHaveLength(50);
  expect(due[0].hubIssueIid).toBe(51);
  expect(due.at(-1)?.hubIssueIid).toBe(2);
});

it('inspects paginated branches and only exposes the managed callback after project and Hub permission checks', async () => {
  let role = 40;
  let events = '{"version":1,"rules":[{"event":"push","action":"run","project":"org/shop"},{"event":"push","action":"run","project":"other"}]}';
  const gl = new GitLabClient(loadConfig({ DETENT_PUBLIC_URL: 'https://detent.test' }), async request => {
    const url = new URL(String(request)), path = decodeURIComponent(url.pathname.replace('/api/v4',''));
    if (path === '/user') return Response.json({ id: 1, username: 'bot' });
    if (path === '/projects/2') return Response.json({ id: 2, path_with_namespace: 'org/shop', default_branch: 'main' });
    if (path.endsWith('/members/all/7')) return Response.json({ access_level: role });
    if (path.endsWith('/members/all/1')) return Response.json({ access_level: 40 });
    if (path.endsWith('/repository/branches')) {
      const first = url.searchParams.get('page') === '1';
      return Response.json([{ name: first ? 'main' : 'develop', protected: first }], { headers: { 'x-next-page': first ? '2' : '' } });
    }
    if (path.endsWith('/hooks')) return Response.json([{ id: 1, url: 'https://detent.test/webhooks/gitlab', push_events: true, token: 'hidden' },
      { id: 2, url: 'https://other.test' }]);
    const files: Record<string,string> = { 'events.json': events,
      'shop.md':'约定', '.gitlab-ci.yml': '' };
    const file = files[path.split('/').pop()!];
    return file === undefined ? new Response(null, { status: 404 }) : Response.json({ content: Buffer.from(file).toString('base64') });
  });
  await gl.initBotIdentity();
  expect(await gl.inspectProject(2,[7])).toMatchObject({ accessLevel: 40, branches: [{ name: 'main', protected: true }, { name: 'develop', protected: false }],
    hooks: [{ id: 1, url: 'https://detent.test/webhooks/gitlab', push_events: true }], hasCI: true, hasOcrRules: false, conventions: '约定',
    rules: [{ event: 'push', action: 'run', project: 'org/shop' }] });
  events = '{"version":1,"rules":[{"event":"push","action":"run","project":42}]}';
  expect(await gl.inspectProject(2,[7])).toMatchObject({ hasCI: true, branches: [{ name: 'main' }, { name: 'develop' }], rules: [] });
  role = 30;
  expect(await gl.inspectProject(2,[7])).toMatchObject({ accessLevel: 40, hasCI: true, hooks: null, branches: [{ name: 'main' }, { name: 'develop' }] });
  role = 20;
  await expect(gl.inspectProject(2,[7])).rejects.toThrow(/权限/);
});

it.each(['safe', 'production rename', 'incomplete list', 'changed pipeline', 'concurrent append', 'identified author', 'requires decision', 'old waiver', 'obsolete pending review', 'interrupted revert question'] as const)(
  'recovers the current MR gate or terminal action from persistent state (%s)', async scenario => {
    const { work, meta, repo, s, root, original, edit } = await workspace();
    const seed = join(root, 'seed');
    await mkdir(join(seed, '.claude/agents'), { recursive: true });
    await writeFile(join(seed, '.claude/agents/release-note-writer.md'), '---\nname: release-note-writer\ndescription: release notes\n---\n');
    await git(['add', '.claude'], seed, root);
    await git(['commit', '-m', 'install writer'], seed, root);
    await git(['push', join(root, '1.git'), 'main'], seed, root);
    const branch = 'detent/promote/work';
    await work.push(branch, '');
    if (scenario === 'interrupted revert question') {
      await work.local('checkout', '--detach', original);
      meta.terminalConflict = 'closed';
      meta.conflictTip = await edit('later human change', 'update the same line');
      await work.push('develop', original);
    }
    const sha = meta.head;
    const pipeline = { id: 5, sha, ref: branch, status: 'success', web_url: 'https://ci.test/5' };
    meta.review = { key: 'current-review', sha, base: await work.head('main'), pipeline: 5, status: 'success', ocr: 'PASSED', decision: { verdict: scenario === 'identified author' ? 'BLOCKED' : 'PASSED', reason: 'code review',
      requiresDecision: scenario === 'requires decision', falsePositiveEvidence: null, responsibleSha: null }, log: '' };
    await repo.updateSessionState(s.id, { promotionBatch: { project: 2, source: 'develop', target: 'main' } });
    const mr = await repo.getOrCreateMrSession(2, 8, 'work');
    await repo.upsertMergeRequest({ sessionId: s.id, worktreeId: null, targetProjectId: 2, targetProjectPath: 'org/repo2', mrIid: 8,
      mrTitle: 'work', mrWebUrl: 'https://git.test/8', sourceBranch: branch, targetBranch: 'main', mrState: 'opened',
      latestPipelineId: 5, latestPipelineStatus: 'success', promotion: meta });
    if (scenario === 'old waiver') {
      meta.review.ocr = 'BLOCKED';
      meta.review.decision.falsePositiveEvidence = 'The checker applies a different file contract.';
      // Older installations stored only waivedSha. Neither an old-format waiver nor a waiver for another review applies.
      Object.assign(meta, { waivedSha: sha, waivedReview: 'previous-review' });
      const [row] = await repo.findMergeRequest(2, 8);
      await repo.upsertMergeRequest({ ...row, promotion: meta });
    }
    if (scenario === 'obsolete pending review') {
      await repo.createApprovalRequest(mr.id, 'ASK_USER', 'promotion', { sha, reviewKey: 'older-failed-run', options: ['develop', 'wait'] });
      await repo.updateSessionState(mr.id, { status: 'WAITING_TOOL' });
    }
    await repo.updateSessionState(mr.id, { promotionDueAt: new Date() });
    const notes: string[] = [];
    let state = scenario === 'interrupted revert question' ? 'closed' : 'opened', description = '', squash = '';
    const config = loadConfig({ EPHEMERAL_ROOT: root });
    class LocalGitLab extends GitLabClient {
      override buildAuthenticatedCloneUrl(url: string) { return url; }
    }
    const gl = new LocalGitLab(config, async (request, init) => {
      const path = new URL(String(request)).pathname.replace('/api/v4', '');
      if (path === '/user') return Response.json({ id: 11, username: 'bot' });
      if (path === '/users') return Response.json([]);
      if (scenario === 'identified author' && path.endsWith('/repository/files/users.json')) {
        const users = [{ id: 'author', gitlab: { username: 'jdoe' }, channels: { email: ['original@example.test'] } },
          { id: 'other', gitlab: { username: 'original' } }];
        return Response.json({ content: Buffer.from(JSON.stringify({ version: 1, users })).toString('base64') });
      }
      if (/^\/projects\/[12]$/.test(path)) return Response.json({ id: Number(path.at(-1)), http_url_to_repo: 'file://' + root + '/' + path.at(-1) + '.git',
        path_with_namespace: 'org/repo' + path.at(-1), default_branch: 'main' });
      if (path.includes('/repository/files/')) return new Response(null, { status: 404 });
      if (path.endsWith('/repository/commits/develop')) return Response.json({ id: meta.conflictTip });
      if (path.endsWith('/pipelines')) return Response.json([pipeline]);
      if (path.endsWith('/diffs')) return Response.json([{ old_path: scenario === 'production rename' ? 'deploy/prod/config' : 'tracked', new_path: 'tracked' }]);
      if (path.endsWith('/notes')) {
        notes.push(JSON.parse(String(init?.body)).body);
        return Response.json({ id: notes.length });
      }
      if (path.endsWith('/merge')) {
        const body = JSON.parse(String(init?.body));
        if (body.sha === sha && body.squash && body.should_remove_source_branch) {
          state = 'merged';
          squash = body.squash_commit_message;
        }
        return Response.json({ state, sha });
      }
      if (path.endsWith('/merge_requests/8')) {
        if (init?.method === 'PUT') {
          description = JSON.parse(String(init.body)).description;
          if (scenario === 'concurrent append') await repo.updateSessionState(s.id, { promotionBatch: { project: 2, source: 'develop', target: 'main',
            plan: [{ action: 'append', mrIid: 8, commitShas: ['a'.repeat(40)], title: 'new work', primaryAuthor: 'A' }] } });
        }
        return Response.json({ iid: 8, title: 'work', source_project_id: 2, target_project_id: 2, source_branch: branch, target_branch: 'main',
          author: { id: 11, username: 'bot' }, state, sha, draft: false, has_conflicts: false, changes_count: scenario === 'incomplete list' ? '2' : '1',
          head_pipeline: { ...pipeline, status: scenario === 'changed pipeline' && description ? 'failed' : 'success' } });
      }
      throw Error('Unexpected GitLab resource ' + path);
    });
    await gl.initBotIdentity();
    const controller = new PromotionController(config, repo, gl, {
      run: async () => JSON.stringify({ summary: 'fix', changes: 'change', impact: 'service', verification: 'checked', squashMessage: 'Fix' }),
    }, new InteractionGateway(config, repo));
    await controller.scan();
    await controller.drain();
    if (scenario === 'interrupted revert question') {
      expect(notes.join('\n')).toContain('回退存在冲突');
      expect(await repo.getLatestPendingApproval(mr.id)).toMatchObject({ approvalType: 'ASK_USER', toolInput: { terminal: 'closed' } });
      expect((await repo.getSession(mr.id))?.status).toBe('WAITING_TOOL');
      expect(await work.remoteHead('develop')).toBe(meta.conflictTip);
      return;
    }
    if (scenario === 'identified author') {
      expect(notes.join('\n')).toContain('@jdoe');
      expect(notes.join('\n')).not.toContain('@original');
      expect(notes.join('\n')).toContain('授权 Bot 自动修复');
      expect(state).toBe('opened');
      return;
    }
    if (scenario === 'old waiver') {
      expect(state).toBe('opened');
      expect((await repo.getLatestPendingApproval(mr.id))?.toolInput).toMatchObject({ reviewKey: 'current-review', options: ['develop', 'waive'] });
      return;
    }
    if (scenario === 'obsolete pending review') {
      expect(state).toBe('merged');
      expect((await repo.getLatestApproval(mr.id))?.status).toBe('EXPIRED');
      return;
    }
    if (scenario === 'requires decision') {
      expect(await repo.getLatestPendingApproval(mr.id)).toMatchObject({ approvalType: 'ASK_USER' });
    } else {
      expect(description).toContain('org/repo1#72');
      expect(description).toContain(sha);
    }
    expect(state).toBe(scenario === 'safe' ? 'merged' : 'opened');
    if (scenario === 'safe') expect(squash).toContain('Co-authored-by: Original <original@example.test>');
    if (scenario === 'production rename') expect(notes.join('\n')).toContain('生产路径，禁止 Bot 自动合并');
    expect(await repo.getSession(s.id)).not.toMatchObject({ status: 'DONE' });
  });

it('recovers a published branch after interrupted MR creation and reuses its batch and author history', async () => {
  const { work, meta, repo, root } = await workspace();
  const seed = join(root, 'seed');
  await mkdir(join(seed, '.claude/agents'), { recursive: true });
  for (const name of ['promote-splitter', 'release-note-writer'])
    await writeFile(join(seed, '.claude/agents/' + name + '.md'), '---\nname: ' + name + '\ndescription: test role\n---\n');
  await git(['add', '.claude'], seed, root);
  await git(['commit', '-m', 'install promotion agents'], seed, root);
  await git(['push', join(root, '1.git'), 'main'], seed, root);
  const config = loadConfig({ EPHEMERAL_ROOT: root });
  const boards: { iid: number; title: string; description: string }[] = [];
  const mrs: { iid: number; title: string; source_branch: string; target_branch: string; web_url: string }[] = [];
  const comments: string[] = [];
  let interrupted = false;
  class LocalGitLab extends GitLabClient { override buildAuthenticatedCloneUrl(url: string) { return url; } }
  const gl = new LocalGitLab(config, async (request, init) => {
    const path = new URL(String(request)).pathname.replace('/api/v4', '');
    if (path === '/user') return Response.json({ id: 11, username: 'bot' });
    if (/^\/projects\/[12]$/.test(path)) return Response.json({ id: Number(path.at(-1)),
      http_url_to_repo: 'file://' + root + '/' + path.at(-1) + '.git', path_with_namespace: 'org/repo' + path.at(-1), default_branch: 'main' });
    if (decodeURIComponent(path).endsWith('/repository/files/projects/org/repo2.md'))
      return Response.json({ content: Buffer.from('晋级目标分支：main。\n明确缺陷允许 Bot 自动修复。').toString('base64') });
    if (path.includes('/repository/files/')) return new Response(null, { status: 404 });
    if (path === '/projects/1/issues') {
      if (init?.method !== 'POST') return Response.json(boards);
      const issue = { iid: 80 + boards.length, ...JSON.parse(String(init.body)), author: { id: 11 } };
      boards.push(issue);
      return Response.json(issue);
    }
    if (path.endsWith('/merge_requests') && init?.method === 'GET') return Response.json(mrs);
    if (path.endsWith('/merge_requests') && init?.method === 'POST') {
      if (!interrupted) {
        interrupted = true;
        return Response.json({ message: 'temporary service interruption' }, { status: 503 });
      }
      const mr = { ...JSON.parse(String(init.body)), iid: 9, state: 'opened', web_url: 'https://git.test/org/repo2/-/merge_requests/9' };
      mrs.push(mr);
      return Response.json(mr);
    }
    if (path.includes('/notes')) {
      comments.push(JSON.parse(String(init?.body)).body);
      return Response.json({ id: comments.length });
    }
    throw Error('Unexpected GitLab resource ' + path);
  });
  await gl.initBotIdentity();
  const controller = () => new PromotionController(config, repo, gl, { run: async turn => {
    const { input } = JSON.parse(turn.prompt);
    return turn.issueLabels?.includes('agent::promote-splitter') ? JSON.stringify({ units: [{ action: 'create', slug: 'probe',
      title: 'probe', commitShas: input.commits.map((c: Original) => c.sha), primaryAuthor: 'Original' }] }) :
      JSON.stringify({ summary: 'probe', changes: 'change', impact: 'service', verification: 'pending', squashMessage: 'Probe' });
  } }, new InteractionGateway(config, repo));
  const first = controller();
  await first.ingest({ kind: 'push', eventId: 'delivery', project: { id: 2, path: 'org/repo2' }, ref: 'develop', actor: { id: 7 },
    raw: {}, summary: 'develop' }, 0);
  await first.scan();
  await first.drain();
  const session = (await repo.getSessionByIssue(1, 80))!;
  expect(session.promotionBatch?.plan?.[0].preparedHead).toBeTruthy();
  const branch = 'detent/promote/probe-' + meta.originals[0].sha.slice(0, 10);
  const head = await work.remoteHead(branch);
  expect(head).toBe(session.promotionBatch!.plan![0].preparedHead);
  expect(mrs).toHaveLength(0);
  await repo.updateSessionState(session.id, { promotionDueAt: new Date() });
  const replacement = controller();
  await replacement.scan();
  await replacement.drain();
  expect(boards).toHaveLength(1);
  expect(mrs.map(m => m.target_branch)).toEqual(['main']);
  expect(await work.remoteHead(branch)).toBe(head);
  expect(comments.some(n => n.includes(mrs[0].web_url))).toBe(true);
  expect((await repo.findMergeRequest(2,9))[0].promotion?.originals.map(c => [c.sha,c.email])).toEqual([[meta.originals[0].sha,'original@example.test']]);
  expect((await repo.getSessionByMr(2,9))?.promotionDueAt).toBeTruthy();
});

it('promotes a clean feature merge once and preserves the two feature authors', async () => {
  const { work, base, original } = await workspace();
  await work.local('checkout', '--detach', base);
  await writeFile(join(work.dir, 'independent'), 'new');
  await work.local('add', 'independent');
  await work.local('commit', '--author=Other <other@example.test>', '-m', 'independent');
  const feature = await work.local('rev-parse', 'HEAD');
  await work.local('checkout', '--detach', original);
  await work.local('merge', '--no-ff', '-m', 'Integrate feature', feature);
  const tip = await work.local('rev-parse', 'HEAD');
  const commits = await work.originals(base, tip, new Set());
  expect(commits.map(c => c.sha).sort()).toEqual([original, feature].sort());
  const picked = await work.pick(base, commits.map(c => c.sha));
  expect(await work.local('diff', tip, picked)).toBe('');
  expect((await work.local('log', '--format=%ae', base + '..' + picked)).split('\n').sort()).toEqual(['original@example.test', 'other@example.test']);
});

it('recovers a first-parent pick and preserves an originally empty commit', async () => {
  const { work, base, original } = await workspace();
  await work.local('checkout', '--detach', base);
  await writeFile(join(work.dir, 'added'), 'feature');
  await work.local('add', 'added');
  await work.local('commit', '-m', 'New file');
  const other = await work.local('rev-parse', 'HEAD');
  await work.local('checkout', '--detach', original);
  await work.local('merge', '--no-ff', '-m', 'Integrate', other);
  const merge = await work.local('rev-parse', 'HEAD');
  await work.local('commit', '--allow-empty', '-m', 'Trigger build');
  const empty = await work.local('rev-parse', 'HEAD');
  const head = await work.pick(base, [merge, empty]);
  await work.local('push', 'origin', 'HEAD:refs/merge-requests/8/head');
  const result = await work.recoverOriginals(8, base, head, empty);
  expect(result.initialHead).toBe(head);
  expect(result.originals.map(c => [c.sha, c.paths])).toEqual([[merge, ['added']], [empty, []]]);
});

it('schedules queue predecessors first and rejects backward or unqueued dependencies', () => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  const originals = [a,b].map(sha => ({ sha, paths: ['orders.sh'] } as Original));
  const one = { action: 'create' as const, slug: 'one', title: 'first', commitShas: [a], primaryAuthor: 'Dev', queueLabel: 'queue::orders-1' };
  const two = { ...one, slug: 'two', commitShas: [b], dependsOn: [a], queueLabel: 'queue::orders-2' };
  expect(validateUnits([two,one], originals, []).map(u => u.slug)).toEqual(['one','two']);
  expect(() => validateUnits([{ ...one, dependsOn: [b] },two], originals, [])).toThrow(/依赖/);
  expect(() => validateUnits([one,{ ...two, queueLabel: null }], originals, [])).toThrow(/依赖/);
});
