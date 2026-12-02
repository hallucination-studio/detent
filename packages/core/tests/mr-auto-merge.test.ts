import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { TurnInput } from '../src/agent/runner.js';
import { loadConfig } from '../src/config.js';
import type { DetentExtensions, InteractionEvent, InteractionAction } from '../src/extensions.js';
import { GitLabClient, type LiveMr, type MergeRequestDiscussion } from '../src/gitlab/client.js';
import { createWebhookApp, dispatchWebhook } from '../src/gitlab/webhook.js';
import { WebhookQueue } from '../src/gitlab/webhook-queue.js';
import { InteractionGateway } from '../src/orchestrator/interaction-gateway.js';
import { MrAutoMerge } from '../src/orchestrator/mr-auto-merge.js';
import { MergeRequestOrchestrator } from '../src/orchestrator/mr-orchestrator.js';
import { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import { git } from '../src/workspace/ephemeral-sandbox.js';
import { bareProjects } from './bare-projects.js';
import { InMemoryDetentRepository } from './memory-repository.js';

const author = { id: 7, username: 'dev', name: 'Author' };
const bot = { id: 9, username: 'detent', name: 'Bot' };
const reviewer = { id: 8, username: 'reviewer', name: 'Reviewer' };
const original = 'Keep these details.\n\nCloses #12, fixes team/app#13 and https://git.example/team/other/-/issues/7.';

async function setup(policy: Record<string, unknown> = {}, guard?: DetentExtensions['canAutoMergeMr']) {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-auto-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const projects = await bareProjects(root);
  const seed = path.join(root, 'seed');
  const target = path.join(root, '2.git');
  const base = (await git(['rev-parse', 'HEAD'], seed, root)).trim();
  for (const branch of ['product-a', 'product-b']) await git(['branch', branch, base], target, root);
  async function push(content: string) {
    await writeFile(path.join(seed, 'tracked'), content);
    await git(['commit', '-am', 'Update tracked file'], seed, root);
    await git(['push', target, 'HEAD:feature'], seed, root);
    return (await git(['rev-parse', 'HEAD'], seed, root)).trim();
  }
  const sha = await push('first\n');
  const cfg = loadConfig({ EPHEMERAL_ROOT: path.join(root, 'runs'), GITLAB_WEBHOOK_SECRET: 'hook-secret',
    OCR_COMMAND: path.join(root, 'ocr'), OCR_API_KEY: 'ocr-test-private' });
  const mr: LiveMr & { sha: string } = { iid: 1, target_project_id: 2, source_project_id: 2, state: 'opened', sha,
    source_branch: 'feature', target_branch: 'main', assignees: [], author, title: 'Improve parser', description: original,
    web_url: 'https://git.example/team/app/-/merge_requests/1', changes_count: '1',
    head_pipeline: { id: 11, status: 'running', ref: 'feature', sha } };
  const workflow = { ocr: { enabled: false }, ...policy };
  const notes = new Map<number, string>();
  const discussions: MergeRequestDiscussion[] = [];
  const merges: Record<string, unknown>[] = [];
  const approvals: { user: typeof author }[] = [];
  const users = new Map([[7, author], [8, reviewer]]);
  const repo = new InMemoryDetentRepository();
  const gitlab = new GitLabClient(cfg, async (resource, init) => {
    const url = new URL(String(resource));
    const api = decodeURIComponent(url.pathname).slice('/api/v4'.length);
    const body = init?.body && JSON.parse(String(init.body));
    if (api === '/user') return Response.json(bot);
    if (api === '/users') return Response.json([...users.values()].filter(u => u.username === url.searchParams.get('username')));
    if (api === '/projects/2') return Response.json(await projects.getProject(2));
    if (api.startsWith('/projects/2/members/all/')) {
      return Response.json({ access_level: users.has(Number(api.split('/').pop())) ? 40 : 10 });
    }
    if (api.startsWith('/projects/1/repository/files/')) {
      const file = api.slice('/projects/1/repository/files/'.length);
      const doc = file === 'users.json' ? { version: 1, users: [{ id: 'lead', roles: ['review', 'prod_approver'], gitlab: { username: 'reviewer' } }] }
        : file === 'workflows/mr/projects/org/project2.json' ? workflow : null;
      return doc ? Response.json({ content: Buffer.from(JSON.stringify(doc)).toString('base64') }) : new Response(null, { status: 404 });
    }
    const route = api.replace('/projects/2/merge_requests/1', '');
    if (!route) {
      if (body?.description) mr.description = body.description;
      return Response.json(mr);
    }
    if (route === '/commits') return Response.json([{ id: sha, title: 'Update tracked file' }]);
    if (route === '/diffs') return Response.json([{ old_path: 'tracked', new_path: 'tracked', diff: '+first' }]);
    if (route === '/versions') return Response.json([{ id: 1, start_commit_sha: base, base_commit_sha: base, head_commit_sha: mr.sha }]);
    if (route === '/approvals') return Response.json({ approved_by: approvals });
    if (route === '/discussions') {
      if (init?.method === 'POST') {
        if (body.position.head_sha !== mr.sha || body.position.new_path !== 'tracked' || body.position.new_line !== 1)
          return new Response('Invalid position', { status: 400 });
        const id = 'diff-' + discussions.length;
        discussions.push({ id, notes: [{ id: 100 + discussions.length, body: body.body, author: bot, resolvable: true, resolved: false }] });
        return Response.json({ id });
      }
      return Response.json(discussions);
    }
    if (route.startsWith('/discussions/') && body?.resolved === true) {
      const thread = discussions.find(t => t.id === route.split('/')[2]);
      if (!thread) return new Response(null, { status: 404 });
      thread.notes.forEach(n => { n.resolved = true; });
      return Response.json(thread);
    }
    if (route.startsWith('/notes')) {
      const id = Number(route.split('/')[2]) || notes.size + 1;
      if (body) notes.set(id, body.body);
      return Response.json({ id, body: notes.get(id) });
    }
    if (route === '/merge') {
      merges.push(body);
      if (mr.state !== 'opened' || body.sha !== mr.sha) return new Response('Head mismatch', { status: 409 });
      mr.state = 'merged';
      return Response.json({ state: mr.state, sha: mr.sha, merge_commit_sha: 'merge-result' });
    }
    throw Error('Unexpected API request ' + api);
  });
  await gitlab.initBotIdentity();
  vi.spyOn(gitlab, 'buildAuthenticatedCloneUrl').mockImplementation(url => url);
  const runner = { run: vi.fn<(turn: TurnInput) => Promise<string>>().mockResolvedValue('{"status":"PASSED","summary":"OK"}') };
  const events: InteractionEvent[] = [];
  const gateway: InteractionGateway = new InteractionGateway(cfg, repo, { onEvent(e) { events.push(e); } }, {
    gitlab, sessionVote: (s, intent, row) => (s.sessionKind === 'mr' ? worker : issues).voteOnApproval(s, intent, row),
    mrVote: (...args) => auto.vote(...args),
  });
  const auto = new MrAutoMerge(cfg, repo, gitlab, runner, guard, gateway);
  const worker = new MergeRequestOrchestrator(cfg, repo, gitlab, runner, { gateway, autoMerge: auto, runHubEvent: vi.fn() });
  const issues = new SessionOrchestrator(cfg, repo, gitlab, runner, {}, undefined, gateway);
  const errors: unknown[] = [];
  const queue = new WebhookQueue((event, id) => dispatchWebhook(issues, event, id, worker), error => errors.push(error));
  const app = createWebhookApp(cfg, gitlab, (id, event) => queue.submit(id, event));
  let serial = 0;
  const post = (payload: object) => app.inject({ method: 'POST', url: '/webhooks/gitlab', payload,
    headers: { 'x-gitlab-token': 'hook-secret', 'idempotency-key': String(++serial) } });
  const drain = async () => { await queue.drain(); await worker.drain(); expect(errors).toEqual([]); };
  onTestFinished(async () => { queue.stop(); await queue.drain(); await app.close(); });
  const change = (action = 'open', extra = {}, user = author, changes?: object) => post({ object_kind: 'merge_request', project: { id: 2 }, user, changes,
    object_attributes: { iid: 1, state: 'opened', action, last_commit: { id: mr.sha }, ...extra } });
  const pipeline = (status: string, head = mr.sha) => post({ object_kind: 'pipeline', project: { id: 2 }, merge_request: { iid: 1 },
    object_attributes: { id: 11, ref: 'feature', sha: head, status } });
  const note = (body: string, user = author, extra = {}) => post({ object_kind: 'note', project: { id: 2 }, user,
    merge_request: { iid: 1, state: 'opened' }, object_attributes: { id: 21, noteable_type: 'MergeRequest', note: body, ...extra } });
  const run = () => repo.getMrWorkflowRunBySha(2, 1, mr.sha);
  const ocr = (script: string) => writeFile(cfg.ocrCommand, '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
  return { mr, cfg, workflow, root, repo, notes, discussions, merges, approvals, runner, gitlab, auto, push, gateway, events,
    change, pipeline, note, run, drain, ocr };
}

it('converges overlapping open and CI deliveries on one SHA-bound squash merge and preserves the original description', async () => {
  const t = await setup({ steps: [{ type: 'agent', name: 'review', prompt: 'Inspect tracked' }] });
  let entered!: () => void;
  let finish!: (verdict: string) => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const verdict = new Promise<string>(resolve => { finish = resolve; });
  t.runner.run.mockImplementation(async () => { entered(); return verdict; });
  await t.change();
  await started;
  expect((await t.run())?.status).toBe('RUNNING');
  t.mr.head_pipeline!.status = 'success';
  await Promise.all([t.pipeline('success'), t.change('reopen')]);
  finish('{"status":"PASSED","summary":"Checked"}');
  await t.drain();
  expect(t.merges).toHaveLength(1);
  expect(t.merges[0]).toMatchObject({ sha: t.mr.sha, squash: true, should_remove_source_branch: true });
  for (const ref of ['Closes #12', 'fixes team/app#13', 'https://git.example/team/other/-/issues/7'])
    expect(t.merges[0].squash_commit_message).toContain(ref);
  expect(t.mr.description).toContain('<details><summary>原始 MR 描述</summary>\n\n' + original + '\n\n</details>');
  expect(t.mr.description).toContain('- tracked');
  expect(await t.run()).toMatchObject({ status: 'MERGED', mergedSha: 'merge-result', stepsStatus: 'PASSED' });
  expect(await readdir(t.cfg.ephemeralRoot)).toEqual([]);
  expect(t.runner.run).toHaveBeenCalledOnce();
});

it('supersedes old commits, rejects a stale pipeline and does not carry approval forward', async () => {
  const t = await setup({ approval_mode: 'manual_approval', approvers: ['user:lead'] });
  await t.change(); await t.drain();
  await t.note('/approve', reviewer); await t.drain();
  expect((await t.run())?.approvedBy).toBe('reviewer');
  const old = t.mr.sha;
  t.mr.sha = await t.push('next\n');
  await t.change('update', { oldrev: old }); await t.drain();
  expect((await t.repo.getMrWorkflowRunBySha(2, 1, old))?.status).toBe('SUPERSEDED');
  expect((await t.run())?.approvedBy).toBeNull();
  t.mr.head_pipeline!.status = 'success';
  await t.pipeline('success', old); await t.drain();
  expect(t.merges).toEqual([]);
  t.mr.head_pipeline!.sha = t.mr.sha;
  await t.change('approved', {}, author); await t.drain();
  expect((await t.run())?.approvedBy).toBeNull();
  t.approvals.push({ user: author });
  await t.pipeline('success'); await t.drain();
  expect(t.merges).toEqual([]);
  await t.change('approved', {}, reviewer); await t.drain();
  expect(t.merges.map(m => m.sha)).toEqual([t.mr.sha]);
});

it.each(['resolve', 'waive'] as const)('publishes blocked OCR findings, notifies the reviewers and merges after %s', async mode => {
  const t = await setup({ gitlab_ci: 'skip', ocr: { enabled: true }, notify_users: ['role:review'], approvers: ['user:lead'] });
  await t.ocr(`echo '[{"severity":"High","file":"tracked","line":1,"message":"Incorrect result"},{"severity":"critical","file":"tracked","line":1,"message":"Missing check"}]'`);
  await t.change(); await t.drain();
  expect(await t.run()).toMatchObject({ status: 'BLOCKED', ocrStatus: 'BLOCKED', ocrBlockingCount: 2, blockingDiscussionIds: ['diff-0', 'diff-1'] });
  const summary = t.notes.get((await t.run())!.summaryNoteId!)!;
  for (const value of ['@reviewer', '@dev', 'Incorrect result', 'Missing check']) expect(summary).toContain(value);
  expect(t.merges).toEqual([]);
  expect(t.runner.run).not.toHaveBeenCalled();
  if (mode === 'resolve') {
    t.discussions[0].notes[0].resolved = true;
    await t.pipeline('success'); await t.drain();
    expect(t.merges).toEqual([]);
    t.discussions[1].notes[0].resolved = true;
    await t.change('update', { blocking_discussions_resolved: true }, reviewer, {});
  } else {
    await t.note('/waive-ocr false positive'); await t.drain();
    expect((await t.run())?.ocrStatus).toBe('BLOCKED');
    t.discussions.push({ id: 'human', notes: [{ id: 51, body: 'Please check', resolvable: true, resolved: false }] });
    await t.note('/waive-ocr false positive', reviewer); await t.drain();
    expect(await t.run()).toMatchObject({ ocrStatus: 'WAIVED', ocrWaivedBy: 'reviewer' });
    expect(t.merges).toEqual([]);
    t.discussions[2].notes[0].resolved = true;
    await t.pipeline('success');
  }
  await t.drain();
  expect(t.merges).toHaveLength(1);
});

it('keeps OCR errors closed even after waiver and redacts credentials in the failure summary', async () => {
  const t = await setup({ gitlab_ci: 'skip', ocr: { enabled: true } });
  await t.ocr('echo ocr-test-private >&2; exit 1');
  await t.change(); await t.drain(); await t.note('/waive-ocr'); await t.drain();
  expect(await t.run()).toMatchObject({ ocrStatus: 'ERROR', status: 'BLOCKED', ocrWaivedBy: null });
  expect([...t.notes.values()].join('\n')).toMatch(/ERROR.*\n.*exit 1/);
  expect([...t.notes.values()].join('\n')).not.toContain('ocr-test-private');
  expect(t.merges).toEqual([]);
  expect(await readdir(t.cfg.ephemeralRoot)).toEqual([]);
});

it('requires a complete diff before invoking the extension and publishes its denial before rewriting', async () => {
  const guard = vi.fn<NonNullable<DetentExtensions['canAutoMergeMr']>>(async ctx => ({ ok: false, reason: 'Protected ' + ctx.diffs[0].old_path }));
  const t = await setup({ gitlab_ci: 'if_present' }, guard);
  t.mr.head_pipeline = null;
  t.mr.changes_count = '1000+';
  await t.change(); await t.drain();
  expect(guard).not.toHaveBeenCalled();
  expect([...t.notes.values()].join('\n')).toContain('完整');
  t.mr.changes_count = '1';
  await t.pipeline('success'); await t.drain();
  expect([...t.notes.values()].join('\n')).toContain('Protected tracked');
  expect(t.mr.description).toBe(original);
  expect(t.merges).toEqual([]);
});

it.each(['product-a', 'product-b'])('applies the project branch policy on %s and honors explicit overrides', async target => {
  const t = await setup({ target_branches: ['product-a', 'product-b'], exclude_source_branches: ['release/*'] });
  t.mr.target_branch = 'main';
  await t.change(); await t.drain();
  t.mr.target_branch = target; t.mr.source_branch = 'release/test';
  await t.change(); await t.drain();
  t.mr.source_branch = 'feature'; t.mr.draft = true;
  await t.change(); await t.drain();
  expect(await t.run()).toBeNull();
  t.mr.draft = false;
  await t.change(); await t.drain();
  expect((await t.run())?.status).toBe('READY');
  await t.note('/auto-merge off'); await t.drain();
  t.mr.head_pipeline!.status = 'success';
  t.mr.target_branch = 'main';
  await t.pipeline('success'); await t.drain();
  expect((await t.run())?.autoMergeOverride).toBe('disabled');
  expect(t.merges).toEqual([]);
  await t.note('/auto-merge', { ...author, id: 99 }); await t.drain();
  expect(t.merges).toEqual([]);
  await t.note('/auto-merge'); await t.drain();
  expect(await t.run()).toMatchObject({ status: 'MERGED', autoMergeOverride: 'enabled' });
});

it('fails custom commands with bounded execution and cleans the checkout', async () => {
  const t = await setup({ gitlab_ci: 'skip', steps: [
    { type: 'command', name: 'isolated', command: 'test -z "$OCR_API_KEY$GITLAB_TOKEN$GIT_CONFIG_VALUE_0" && test -f tracked' },
    { type: 'command', name: 'broken', command: 'echo build-failed >&2; exit 7' },
  ] });
  await t.change(); await t.drain();
  expect(await t.run()).toMatchObject({ stepsStatus: 'FAILED', stepsSummary: expect.stringMatching(/isolated · PASSED[\s\S]*exit 7.*build-failed/) });
  expect(t.merges).toEqual([]);
  expect(await readdir(t.cfg.ephemeralRoot)).toEqual([]);
});

it('requires a passing verdict from a read-only agent step', async () => {
  const t = await setup({ gitlab_ci: 'skip', steps: [{ type: 'agent', name: 'review', prompt: 'Inspect tracked' }] });
  t.runner.run.mockImplementation(async turn => {
    expect((await turn.gate.canUseTool('Write', { file_path: 'repo/tracked', content: '' })).behavior).toBe('deny');
    return '{"status":"BLOCKED","summary":"missing invariant"}';
  });
  await t.change(); await t.drain();
  expect(await t.run()).toMatchObject({ stepsStatus: 'FAILED', stepsSummary: expect.stringContaining('missing invariant') });
  expect(t.merges).toEqual([]);
});

it('retries a failed merge without nesting the generated description or losing GitLab approval', async () => {
  const t = await setup({ approval_mode: 'manual_approval', approvers: ['role:review'] });
  await t.change(); await t.drain();
  t.approvals.push({ user: reviewer });
  t.mr.head_pipeline!.status = 'success';
  vi.spyOn(t.gitlab, 'mergeMergeRequest').mockRejectedValueOnce(Error('merge temporarily unavailable'));
  await expect(t.auto.onPipelineSuccess(2, 1, t.mr.sha)).rejects.toThrow('temporarily unavailable');
  const rewritten = t.mr.description;
  await t.pipeline('success'); await t.drain();
  expect(t.mr.description).toBe(rewritten);
  expect(t.mr.description?.match(/原始 MR 描述/g)).toHaveLength(1);
  expect(await t.run()).toMatchObject({ status: 'MERGED' });
});

it('keeps findings without a valid diff position in the summary and requires a waiver', async () => {
  const t = await setup({ gitlab_ci: 'skip', ocr: { enabled: true } });
  await t.ocr(`echo '[{"severity":"high","file":"tracked","line":1,"message":"first"},{"severity":"high","file":"tracked","line":9,"message":"outside diff"}]'`);
  await t.change(); await t.drain();
  t.discussions[0].notes[0].resolved = true;
  await t.pipeline('success'); await t.drain();
  expect(await t.run()).toMatchObject({ ocrBlockingCount: 2, blockingDiscussionIds: ['diff-0'], ocrSummary: expect.stringContaining('outside diff') });
  expect(t.merges).toEqual([]);
  await t.note('/waive-ocr reviewed both findings'); await t.drain();
  expect(t.merges).toHaveLength(1);
});

it('honors a cancellation during a running review and carries it to a new head', async () => {
  const t = await setup({ gitlab_ci: 'skip', steps: [{ type: 'agent', name: 'review', prompt: 'Read changes' }] });
  let entered!: () => void;
  let finish!: (result: string) => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const verdict = new Promise<string>(resolve => { finish = resolve; });
  t.runner.run.mockImplementation(async () => { entered(); return verdict; });
  await t.change();
  await started;
  try {
    await t.note('/auto-merge cancel');
    await vi.waitFor(async () => expect((await t.run())?.autoMergeOverride).toBe('disabled'));
  } finally {
    finish('{"status":"PASSED","summary":"OK"}');
  }
  await t.drain();
  const oldrev = t.mr.sha;
  t.mr.sha = await t.push('after cancel');
  await t.change('update', { oldrev }); await t.drain();
  expect(t.merges).toEqual([]);
  expect(t.runner.run).toHaveBeenCalledOnce();
  expect((await t.repo.getLatestMrWorkflowRun(2, 1))?.autoMergeOverride).toBe('disabled');
});

it('starts a label-enabled workflow on a new head delivered by CI after a repair push', async () => {
  const t = await setup({ enabled: false });
  await t.change(); await t.drain();
  expect(await t.run()).toBeNull();
  t.mr.labels = ['detent::auto-merge'];
  await t.change('update', { labels: t.mr.labels }, author, { labels: { previous: [], current: [{ title: t.mr.labels[0] }] } });
  await t.drain();
  expect((await t.run())?.status).toBe('READY');
  const old = t.mr.sha;
  t.mr.sha = await t.push('fixed CI');
  t.mr.head_pipeline = { id: 12, sha: t.mr.sha, status: 'success', ref: 'feature' };
  await t.pipeline('success'); await t.drain();
  expect((await t.repo.getMrWorkflowRunBySha(2, 1, old))?.status).toBe('SUPERSEDED');
  expect(t.merges.map(m => m.sha)).toEqual([t.mr.sha]);
});

it('rejects unauthorized MR events, revokes workflow approval via /reject, and reruns on target_branch change', async () => {
  const t = await setup({ target_branches: ['product-a', 'product-b'], approval_mode: 'manual_approval', approvers: ['user:lead'] });
  t.mr.target_branch = 'product-a';
  await t.change('open', {}, { id: 99, username: 'outsider', name: 'Outsider' }); await t.drain();
  expect(await t.run()).toBeNull();
  await t.change('open', {}, author); await t.drain();
  expect((await t.run())?.status).toBe('READY');
  await t.note('/approve', reviewer); await t.drain();
  expect((await t.run())?.approvedBy).toBe('reviewer');
  await t.note('/reject', reviewer); await t.drain();
  expect((await t.run())?.approvedBy).toBeNull();
  t.mr.head_pipeline!.status = 'success';
  await t.pipeline('success'); await t.drain();
  expect(t.merges).toEqual([]);
  t.mr.target_branch = 'product-b';
  await t.change('update', { target_branch: 'product-b' }, author, { target_branch: { previous: 'product-a', current: 'product-b' } });
  await t.drain();
  expect(t.merges).toEqual([]);
  await t.note('/approve', reviewer); await t.drain();
  expect(t.merges).toHaveLength(1);
});

it('never passes an OCR ERROR run even if ocr.enabled is later turned off in Hub', async () => {
  const ocr = { enabled: true };
  const t = await setup({ gitlab_ci: 'skip', ocr });
  await t.ocr('exit 1');
  await t.change(); await t.drain();
  expect((await t.run())?.ocrStatus).toBe('ERROR');
  ocr.enabled = false;
  await t.pipeline('success'); await t.drain();
  expect(t.merges).toEqual([]);
});

it.each(['production path', 'production environment', 'development'])('rechecks proxy authority and pins the merge for %s', async tier => {
  const prod = tier !== 'development';
  const guard = vi.fn<NonNullable<DetentExtensions['canAutoMergeMr']>>().mockResolvedValue({ ok: true });
  const t = await setup({ approval_mode: 'manual_approval', ...(tier === 'production environment' && { environment: 'production' }) }, guard);
  if (tier === 'production path') vi.spyOn(t.gitlab, 'listMergeRequestDiffs').mockResolvedValue([
    { old_path: 'PRODUCTION/values.yml', new_path: 'config/values.yml', diff: 'rename' },
  ]);
  await t.change(); await t.drain();
  const opened = t.events.find(e => e.type === 'interaction.opened' && e.ticket.kind === 'mr_merge');
  if (opened?.type !== 'interaction.opened' || opened.ticket.kind !== 'mr_merge') throw Error('Missing MR merge card');
  expect(opened.ticket.isProd).toBe(prod);
  const action: InteractionAction = { source: 'review-console', actorUsername: reviewer.username, action: 'merge',
    ticket: { kind: opened.ticket.kind, refKey: opened.refKey } };
  const vote = (override: Partial<InteractionAction> = {}) => t.gateway.dispatchInteraction({ ...action, ...override });
  expect((await vote()).ok).toBe(false); // CI is still running.
  t.mr.head_pipeline!.status = 'success';
  if (prod) {
    const approve = await vote({ action: 'approve', ticket: { kind: 'mr_approval', refKey: opened.refKey } });
    expect(approve.ok).toBe(true);
    expect((await vote({ policy: { allowProdProxyMerge: false } })).ok).toBe(false);
    expect((await vote({ actorUsername: author.username })).ok).toBe(false);
  }
  guard.mockResolvedValue({ ok: false, reason: 'change freeze' });
  expect(await vote()).toEqual({ ok: false, message: 'change freeze' });
  expect(t.merges).toEqual([]);
  guard.mockResolvedValue({ ok: true });
  const session = await t.repo.getOrCreateSession(1, 12, 'linked MR');
  const link = await t.repo.upsertMergeRequest({ sessionId: session.id, worktreeId: null, targetProjectId: 2, targetProjectPath: 'org/project2',
    mrIid: 1, mrTitle: t.mr.title, mrState: 'opened', mrWebUrl: t.mr.web_url, sourceBranch: 'feature', targetBranch: 'main',
    latestPipelineId: null, latestPipelineStatus: null });
  // A terminal webhook may record the service account before the merge HTTP response arrives.
  const merge = t.gitlab.mergeMergeRequest.bind(t.gitlab);
  vi.spyOn(t.gitlab, 'mergeMergeRequest').mockImplementation(async (...args) => {
    const merged = await merge(...args);
    await t.repo.markMergeRequestMerged(link.id, merged.merge_commit_sha!, bot.username);
    return merged;
  });
  expect((await vote()).ok).toBe(true);
  expect((await vote()).ok).toBe(false);
  expect(t.merges.map(m => m.sha)).toEqual([t.mr.sha]);
  expect(await t.repo.listSessionMergeRequests(session.id)).toMatchObject([{ mergedBy: reviewer.username, mrState: 'merged' }]);
  const originalCard = t.notes.get((await t.run())!.summaryNoteId!)!;
  for (const text of [t.mr.title, '@reviewer', '通过 review-console', t.mr.sha]) expect(originalCard).toContain(text);
  expect(t.events).toContainEqual(expect.objectContaining({ type: 'interaction.resolved', ticket: opened.ticket,
    resolution: expect.objectContaining({ status: 'merged', source: action.source, actorUsername: reviewer.username }) }));
});

it('rejects stale heads both at dispatch and after the final live read', async () => {
  const t = await setup({ approval_mode: 'manual_approval' });
  await t.change(); await t.drain();
  const opened = t.events.find(e => e.type === 'interaction.opened' && e.ticket.kind === 'mr_merge');
  if (opened?.type !== 'interaction.opened') throw Error('Missing merge card');
  const vote = () => t.gateway.dispatchInteraction({ source: 'review-console', actorUsername: reviewer.username, action: 'merge',
    ticket: { kind: 'mr_merge', refKey: opened.refKey } });
  t.mr.head_pipeline!.status = 'success';
  const changeHead = vi.spyOn(t.gitlab, 'listMergeRequestCommits').mockImplementationOnce(async () => {
    t.mr.sha = 'b'.repeat(40);
    return [];
  });
  expect((await vote()).ok).toBe(false);
  expect(changeHead).toHaveBeenCalledOnce();
  expect((await vote()).ok).toBe(false);
  expect(t.merges).toEqual([]);
});
