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

const notes = { summary: 'Correct readiness', changes: 'Update response', impact: 'Health probe' };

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
  const meta: Promotion = { ...notes, source: 'develop', originals: commits, initialHead, state: { phase: 'VERIFYING', head: initialHead }, attempts: 0 };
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
  const saved = async (sha: string) => { meta.state = { phase: 'SETTLED', outcome: 'merged', maintenanceSha: sha }; };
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
}, 15000);

it('reverts multiple originals newest first and recognizes a previously published revert after restart', async () => {
  const { work, meta, edit, base, original } = await workspace();
  await work.local('checkout', '--detach', original);
  const follow = await edit('another typo', 'follow up');
  await work.push('develop', original);
  meta.originals = await work.originals(base, follow, new Set());
  const save = async (sha: string) => { meta.state = { phase: 'SETTLED', outcome: 'closed', maintenanceSha: sha }; };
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
  const unit = { ...notes, action: 'create' as const, slug: 'sample', title: 'Sample' };
  for (const shas of [[a], [b,a], [a,a,b], [a,b,'3'.repeat(40)]])
    expect(() => validateUnits([{ ...unit, commitShas: shas }], originals, [])).toThrow();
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

it.each(['safe', 'revoked rule', 'conditional rule', 'production rename', 'incomplete list', 'changed pipeline', 'concurrent append', 'splitting', 'lost lease', 'identified author', 'unidentified author', 'requires decision', 'old waiver', 'current waiver', 'obsolete pending review', 'interrupted revert question'] as const)(
  'recovers the current MR gate or terminal action from persistent state (%s)', async scenario => {
    const { work, meta, repo, s, root, original, edit } = await workspace();
    const branch = 'detent/promote/work';
    await work.push(branch, '');
    let conflictTip: string | undefined;
    if (scenario === 'interrupted revert question') {
      await work.local('checkout', '--detach', original);
      conflictTip = await edit('later human change', 'update the same line');
      meta.state = { phase: 'AWAITING_USER', head: meta.initialHead, terminal: 'closed', conflictTip, options: ['develop', 'wait'] };
      await work.push('develop', original);
    }
    const sha = meta.initialHead;
    const pipeline = { id: 5, sha, ref: branch, status: ['identified author','requires decision','unidentified author'].includes(scenario) ? 'failed' : 'success', web_url: 'https://ci.test/5' };
    meta.review = { key: 'current-review', sha, base: await work.head('main'), pipeline: 5, status: pipeline.status, ocr: 'PASSED', decision: { verdict: scenario === 'identified author' ? 'BLOCKED' : 'PASSED', reason: 'code review',
      requiresDecision: scenario === 'requires decision', falsePositiveEvidence: null, responsibleSha: null }, log: '' };
    await repo.updateSessionState(s.id, { promotionBatch: { project: 2, source: 'develop', target: 'main', auto: true } });
    const mr = await repo.getOrCreateMrSession(2, 8, 'work');
    await repo.upsertMergeRequest({ sessionId: s.id, worktreeId: null, targetProjectId: 2, targetProjectPath: 'org/repo2', mrIid: 8,
      mrTitle: 'work', mrWebUrl: 'https://git.test/8', sourceBranch: branch, targetBranch: 'main', mrState: 'opened',
      latestPipelineId: 5, latestPipelineStatus: 'success', promotion: meta });
    if (scenario === 'old waiver' || scenario === 'current waiver') {
      meta.review.ocr = 'BLOCKED';
      meta.review.decision!.falsePositiveEvidence = 'The checker applies a different file contract.';
      meta.state = { phase: 'WAIVED', head: sha, reviewKey: scenario === 'old waiver' ? 'previous-review' : meta.review.key };
      const [row] = await repo.findMergeRequest(2, 8);
      await repo.upsertMergeRequest({ ...row, promotion: meta });
    }
    if (scenario === 'obsolete pending review') {
      await repo.createApprovalRequest(mr.id, 'ASK_USER', 'promotion', { sha, reviewKey: 'older-failed-run', options: ['develop', 'wait'] });
      await repo.updateSessionState(mr.id, { status: 'WAITING_TOOL' });
    }
    if (scenario === 'safe') {
      const bin = join(root, 'bin');
      await mkdir(bin);
      // Exercise the native subprocess boundary and require an actual changed Git range.
      await writeFile(join(bin, 'ocr'), '#!/bin/sh\ngit -C "${13}" diff --quiet "$3" "$5"\n[ "$?" -eq 1 ] || exit 1\nprintf "[]"\n', { mode: 0o700 });
      vi.stubEnv('PATH', bin + ':' + process.env.PATH);
      onTestFinished(() => { vi.unstubAllEnvs(); });
      meta.review = undefined;
      meta.state = { phase: 'PARKED', head: original };
      const [old] = await repo.findMergeRequest(2, 8);
      await repo.upsertMergeRequest({ ...old, promotion: meta });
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
      if (path.endsWith('/members/all/7')) return Response.json({ access_level: 40 });
      if (/\/notes\/\d+$/.test(path)) return Response.json({ body: notes.at(-1) });
      if (path === '/users') return Response.json([]);
      if (scenario === 'identified author' && path.endsWith('/repository/files/users.json')) {
        const users = [{ id: 'author', gitlab: { username: 'jdoe' }, channels: { email: ['original@example.test'] } },
          { id: 'other', gitlab: { username: 'original' } }];
        return Response.json({ content: Buffer.from(JSON.stringify({ version: 1, users })).toString('base64') });
      }
      if (/^\/projects\/[12]$/.test(path)) return Response.json({ id: Number(path.at(-1)), http_url_to_repo: 'file://' + root + '/' + path.at(-1) + '.git',
        path_with_namespace: 'org/repo' + path.at(-1), default_branch: 'main' });
      if (path.endsWith('/repository/files/events.json')) return Response.json({ content: Buffer.from(JSON.stringify({ version: 1,
        rules: [...(scenario === 'conditional rule' ? [{ event: 'push', branch: 'develop', actionType: 'run',
          status: 'ready', hubIssueLabel: 'branch::promote' }] : []),
          { event: 'push', project: 'org/repo2', branch: 'develop', action: scenario === 'revoked rule' ? 'notify' : 'run',
          hubIssueLabel: 'branch::promote' }] })).toString('base64') });
      if (path.includes('/repository/files/')) return new Response(null, { status: 404 });
      if (path.endsWith('/repository/commits/develop')) return Response.json({ id: conflictTip });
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
          if (scenario === 'splitting') await repo.acquireSessionLease(s.id, 'batch-worker', 60);
          if (scenario === 'lost lease') {
            await repo.releaseSessionLease(mr.id, (await repo.getSession(mr.id))!.lockedByPod!);
            await repo.acquireSessionLease(mr.id, 'replacement', 60);
          }
          if (scenario === 'concurrent append') await repo.updateSessionState(s.id, { promotionBatch: { project: 2, source: 'develop', target: 'main',
            plan: [{ ...meta, action: 'append', mrIid: 8, commitShas: ['a'.repeat(40)], title: 'new work' }] } });
        }
        return Response.json({ iid: 8, title: 'work', source_project_id: 2, target_project_id: 2, source_branch: branch, target_branch: 'main',
          author: { id: 11, username: 'bot' }, state, sha: state === 'closed' ? null : sha, draft: false, has_conflicts: false, changes_count: scenario === 'incomplete list' ? '2' : '1',
          head_pipeline: { ...pipeline, status: scenario === 'changed pipeline' && description ? 'failed' : pipeline.status } });
      }
      throw Error('Unexpected GitLab resource ' + path);
    });
    await gl.initBotIdentity();
    const worker = () => new PromotionController(config, repo, gl, {
      run: async () => { throw Error('Unexpected model turn'); },
    }, new InteractionGateway(config, repo));
    const controller = worker();
    await controller.scan();
    await controller.drain();
    if (scenario === 'interrupted revert question') {
      expect(notes.join('\n')).toContain('回退存在冲突');
      const card = (await repo.getLatestPendingApproval(mr.id))!;
      expect(card).toMatchObject({ approvalType: 'ASK_USER', toolInput: { terminal: 'closed', conflictTip } });
      expect((await repo.getSession(mr.id))?.status).toBe('WAITING_TOOL');
      expect(await controller.answer(mr, { userId: 7, username: 'maintainer', type: 'PROMPT', comment: '我将往 develop 补推修复' }, card)).toBe(true);
      const parked = worker();
      await parked.scan();
      await parked.drain();
      expect(await repo.getSession(mr.id)).toMatchObject({ status: 'IDLE', promotionDueAt: null });
      expect((await repo.findMergeRequest(2, 8))[0].promotion?.state).toEqual({ phase: 'PARKED', head: sha, terminal: 'closed', conflictTip, waitOnly: false });
      expect(await work.remoteHead('develop')).toBe(conflictTip);
      const resolved = await edit('raedy', 'resolve the conflicting edit');
      await work.push('develop', conflictTip!);
      conflictTip = resolved;
      await repo.updateSessionState(mr.id, { promotionDueAt: new Date() });
      const resumed = worker();
      await resumed.scan();
      await resumed.drain();
      expect(await repo.getSession(mr.id)).toMatchObject({ status: 'DONE', promotionDueAt: null });
      expect(await work.local('show', (await work.refresh('develop')) + ':tracked')).toBe('before');
      return;
    }
    if (scenario === 'identified author') {
      expect(notes.join('\n')).toContain('@jdoe');
      expect(notes.join('\n')).not.toContain('@original');
      expect(notes.join('\n')).toContain('授权 Bot 自动修复');
      expect(state).toBe('opened');
      return;
    }
    if (scenario === 'unidentified author') {
      const card = (await repo.getLatestPendingApproval(mr.id))!;
      expect(card.toolInput.options).toContain('fix');
      const member = { userId: 7, username: 'maintainer', type: 'PROMPT' as const };
      expect(await controller.answer(mr, { ...member, comment: '需要更多信息' }, card)).toBe(false);
      expect(notes.at(-1)).toContain('请回复当前确认卡的选项编号');
      expect(await controller.answer(mr, { ...member, comment: '1' }, card)).toBe(true);
      expect(await repo.getLatestApproval(mr.id)).toMatchObject({ status: 'APPROVED', decidedBy: 'maintainer' });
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
      expect((await repo.getSession(mr.id))?.promotionDueAt).toBeNull();
      expect(await repo.getLatestPendingApproval(mr.id)).toMatchObject({ approvalType: 'ASK_USER' });
    } else {
      expect(description).toContain('org/repo1#72');
      expect(description).toContain(sha);
    }
    expect(state).toBe(['safe', 'current waiver'].includes(scenario) ? 'merged' : 'opened');
    if (scenario === 'current waiver') expect(description).toContain('OCR 人工豁免');
    if (scenario === 'lost lease') expect(await repo.getSession(mr.id)).toMatchObject({ lockedByPod: 'replacement', recoveryAttempts: 0 });
    if (scenario === 'safe') {
      expect(notes.join('\n')).toMatch(/裁决：PASSED[\s\S]+原生 OCR：PASSED/);
      expect(squash).toContain('Co-authored-by: Original <original@example.test>');
    }
    if (scenario === 'production rename') expect(notes.join('\n')).toContain('生产路径，禁止 Bot 自动合并');
    if (scenario === 'revoked rule' || scenario === 'conditional rule') {
      expect(notes.join('\n')).toContain('晋级规则已停用');
      expect((await repo.getSession(mr.id))?.promotionDueAt).toBeNull();
      expect((await repo.findMergeRequest(2, 8))[0].promotion?.state).toEqual({ phase: 'PARKED', head: sha });
    }
    expect(await repo.getSession(s.id)).not.toMatchObject({ status: 'DONE' });
  }, 15000);

it.each(['repair', 'merge'])('resumes publication and serializes an append with a concurrent %s', async operation => {
  const { work, meta, repo, root, edit, original } = await workspace();
  const seed = join(root, 'seed');
  await mkdir(join(seed, '.claude/agents'), { recursive: true });
  await writeFile(join(seed, '.claude/agents/promote-splitter.md'), '---\nname: promote-splitter\ndescription: test role\n---\n');
  await git(['add', '.claude'], seed, root);
  await git(['commit', '-m', 'install promotion agents'], seed, root);
  await git(['push', join(root, '1.git'), 'main'], seed, root);
  const config = loadConfig({ EPHEMERAL_ROOT: root });
  const boards: { iid: number; title: string; description: string }[] = [];
  const mrs: { iid: number; title: string; source_branch: string; target_branch: string; web_url: string }[] = [];
  const comments: string[] = [];
  let interrupted = false, merged = false;
  class LocalGitLab extends GitLabClient { override buildAuthenticatedCloneUrl(url: string) { return url; } }
  const gl = new LocalGitLab(config, async (request, init) => {
    const path = new URL(String(request)).pathname.replace('/api/v4', '');
    if (path === '/user') return Response.json({ id: 11, username: 'bot' });
    if (/^\/projects\/[12]$/.test(path)) return Response.json({ id: Number(path.at(-1)),
      http_url_to_repo: 'file://' + root + '/' + path.at(-1) + '.git', path_with_namespace: 'org/repo' + path.at(-1), default_branch: 'main' });
    if (path.endsWith('/files/events.json')) return Response.json({ content: Buffer.from(JSON.stringify({ version: 1,
      rules: [{ event: 'push', project: 'org/repo2', branch: 'develop', actionType: 'semantic', allowedActions: ['run','notify'], hubIssueLabel: 'branch::promote',
        targetBranch: 'main', fixMode: 'auto' }] })).toString('base64') });
    if (path.includes('/repository/files/')) return new Response(null, { status: 404 });
    if (path.endsWith('/repository/commits/develop')) return Response.json({ id: await work.remoteHead('develop') });
    if (path === '/projects/1/issues') {
      if (init?.method !== 'POST') return Response.json(boards);
      const issue = { iid: 80 + boards.length, ...JSON.parse(String(init.body)), author: { id: 11 } };
      boards.push(issue);
      return Response.json(issue);
    }
    if (path.endsWith('/merge_requests/9')) {
      const mr = mrs[0];
      return Response.json({ ...mr, state: merged ? 'merged' : 'opened', source_project_id: 2, target_project_id: 2, author: { id: 11 },
        sha: await work.remoteHead(mr.source_branch) });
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
    expect(turn.issueLabels).toContain('agent::promote-splitter');
    return JSON.stringify({ units: [{ ...notes, action: 'create', slug: 'probe',
      title: 'probe', commitShas: input.commits.map((c: Original) => c.sha) }] });
  } }, new InteractionGateway(config, repo));
  const first = controller();
  await first.ingest({ kind: 'push', eventId: 'delivery', action: 'update', status: 'ready', project: { id: 2, path: 'org/repo2' }, ref: 'develop', actor: { id: 7 },
    raw: {}, summary: 'develop' }, { target: 'staging', auto: false, debounceSeconds: 0 });
  await first.scan();
  await first.drain();
  const session = (await repo.getSessionByIssue(1, 80))!;
  expect(session.promotionBatch).toMatchObject({ auto: true, target: 'main', plan: [{ commitShas: [meta.originals[0].sha] }] });
  const branch = 'detent/promote/probe-' + meta.originals[0].sha.slice(0, 10);
  const head = await work.remoteHead(branch);
  expect(head).toMatch(/^[a-f0-9]{40}$/);
  expect(session.promotionBatch?.plan?.[0].preparedHead).toBe(head);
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
  const mr = (await repo.getSessionByMr(2,9))!;
  expect(mr.promotionDueAt).toBeTruthy();
  // A different pod already evaluating the old SHA must finish before the batch reads or replaces its metadata.
  await repo.acquireSessionLease(mr.id, 'review-in-flight', 60);
  const prepare = vi.spyOn(EphemeralSandbox.prototype, 'prepareTurnSandbox');
  onTestFinished(() => { prepare.mockRestore(); });
  await repo.updateSessionState(session.id, { promotionDueAt: new Date() });
  const idle = controller();
  await idle.scan();
  await idle.drain();
  expect(prepare).not.toHaveBeenCalled();
  expect((await repo.getSession(session.id))?.promotionDueAt).toBeNull();
  await work.local('checkout', '--detach', original);
  const follow = await edit('follow-up', 'continue the same change');
  await work.push('develop', original);
  const batch = (await repo.getSession(session.id))!.promotionBatch!;
  expect(batch.plan).toBeUndefined();
  expect(await repo.hasPendingPush(session.id)).toBe(false);
  batch.plan = [{ ...notes, action: 'append', mrIid: 9, title: 'probe', commitShas: [follow] }];
  await repo.updateSessionState(session.id, { promotionBatch: batch, promotionDueAt: new Date() });
  const publishing = controller();
  await publishing.scan();
  await publishing.drain();
  expect(prepare).not.toHaveBeenCalled();
  expect(await work.remoteHead(branch)).toBe(head);
  expect((await repo.getSession(session.id))?.promotionBatch?.plan).toEqual(batch.plan);
  // Recover an MR written just before its completed plan entry could be removed.
  const [append] = batch.plan;
  batch.plan.unshift({ ...notes, action: 'create', slug: 'probe', title: 'probe', commitShas: [original] });
  await repo.updateSessionState(session.id, { promotionBatch: batch, promotionDueAt: new Date() });
  const partial = controller();
  await partial.scan();
  await partial.drain();
  expect((await repo.getSession(session.id))?.promotionBatch?.plan).toEqual([append]);
  expect(mrs).toHaveLength(1);
  if (operation === 'merge') merged = true; // GitLab accepted the pre-append SHA under the earlier MR lease.
  else {
    const [latest] = await repo.findMergeRequest(2, 9);
    latest.promotion!.attempts = 1;
    latest.promotion!.changes = 'A completed repair';
    await repo.upsertMergeRequest(latest);
  }
  await repo.updateSessionState(mr.id, { promotionDueAt: null });
  await repo.releaseSessionLease(mr.id, 'review-in-flight');
  await repo.updateSessionState(session.id, { promotionDueAt: new Date() });
  const resumed = controller();
  await resumed.scan();
  await resumed.drain();
  const appended = (await repo.findMergeRequest(2, 9))[0].promotion!;
  if (merged) {
    expect(appended.originals.map(c => c.sha)).toEqual([original]);
    expect(await work.remoteHead(branch)).toBe(head);
    expect((await repo.getSession(session.id))?.promotionBatch?.plan).toBeUndefined();
    expect((await repo.getSession(session.id))?.promotionDueAt).toBeTruthy();
    return;
  }
  expect(appended.attempts).toBe(1);
  expect(appended.changes).toContain('A completed repair');
  expect(appended.originals.map(c => c.sha)).toEqual([original, follow]);
}, 15000);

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
  expect((await work.local('log', '--format=%B', base + '..' + head))).toContain(empty);
  expect(await work.local('diff', other, head)).toBe('');
  const result = await work.originals(base, empty, new Set([original]));
  expect(result.map(c => [c.sha, c.paths])).toEqual([[other, ['added']], [empty, []]]);
});

it('schedules queue predecessors first and rejects backward or unqueued dependencies', () => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  const originals = [a,b].map(sha => ({ sha, paths: ['orders.sh'] } as Original));
  const one = { ...notes, action: 'create' as const, slug: 'one', title: 'first', commitShas: [a], queueLabel: 'queue::orders-1' };
  const two = { ...one, slug: 'two', commitShas: [b], dependsOn: [a], queueLabel: 'queue::orders-2' };
  expect(validateUnits([two,one], originals, []).map(u => u.slug)).toEqual(['one','two']);
  expect(() => validateUnits([{ ...one, dependsOn: [b] },two], originals, [])).toThrow(/依赖/);
  expect(() => validateUnits([one,{ ...two, queueLabel: null }], originals, [])).toThrow(/依赖/);
});
