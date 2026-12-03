import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, onTestFinished, vi } from 'vitest';
import type { TurnInput } from '../src/agent/runner.js';
import { loadConfig } from '../src/config.js';
import { createWebhookApp, dispatchWebhook } from '../src/gitlab/webhook.js';
import { InteractionGateway } from '../src/orchestrator/interaction-gateway.js';
import { WatchEngine } from '../src/orchestrator/watch-engine.js';
import { WebhookQueue } from '../src/gitlab/webhook-queue.js';
import { MergeRequestOrchestrator } from '../src/orchestrator/mr-orchestrator.js';
import { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import { runHubEvent } from '../src/router/event-policy.js';
import { git } from '../src/workspace/ephemeral-sandbox.js';
import type { LiveMr } from '../src/gitlab/client.js';
import { bareProjects, mockFn } from './bare-projects.js';
import { InMemoryDetentRepository } from './memory-repository.js';

export const bot = { id: 9, username: 'bot', name: 'Bot' };
export const user = { id: 7, username: 'dev' };
export const opened = { object_kind: 'merge_request', project: { id: 2 }, user, assignees: [bot],
  object_attributes: { state: 'opened', action: 'open', iid: 1, title: 'Review me' } };
export const note = (body: string, attrs = {}) => ({
  object_kind: 'note', project: { id: 2 }, user, merge_request: { iid: 1, state: 'opened' },
  object_attributes: { id: 5, noteable_type: 'MergeRequest', note: body, action: 'create', ...attrs },
});
export async function setup(draft = true) {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-stage11-'));
  const config = loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns'), GITLAB_WEBHOOK_SECRET: 'hook',
    JEV_API_KEY: 'test-secret' });
  const projects = await bareProjects(root);
  for (const id of [1, 2, 3]) await git(['branch', 'feature', 'main'], path.join(root, id + '.git'), root);
  const repo = new InMemoryDetentRepository();
  const mr = { iid: 1, target_project_id: 2, source_project_id: 2, source_branch: 'feature', target_branch: 'main',
    sha: 'head', assignees: [bot], state: 'opened' as LiveMr['state'], title: 'Review me', description: 'Update parser',
    web_url: 'https://git/org/app/-/merge_requests/1', draft, has_conflicts: true, detailed_merge_status: 'conflict',
    head_pipeline: { id: 42, status: 'failed', ref: 'feature' } } satisfies LiveMr;
  let noteId = 0;
  const create = async () => ({ id: ++noteId });
  const gitlab = { ...projects, getDeployment: mockFn(), listDeployments: mockFn(), getMergeRequestApprovals: mockFn(),
    getTag: mockFn(), listTags: mockFn(), getPipeline: mockFn(), listProjectHooks: mockFn(), getBotIdentity: () => bot, isBotUser: (id?: number, name?: string) => id === bot.id || name === bot.username,
    hasApprovalPermission: vi.fn(async (_project: number, id: number, _level?: number) => id === user.id),
    getMergeRequest: vi.fn(async () => mr), listOpenMergeRequestsByBranch: mockFn().mockResolvedValue([mr]),
    listOpenMergeRequests: mockFn(), updateMergeRequest: mockFn(), mergeMergeRequest: mockFn(),
    listMergeRequestDiffs: mockFn().mockResolvedValue([{ old_path: 'a', new_path: 'a', diff: 'test-secret' + '改'.repeat(40000) }]),
    listMergeRequestDiscussions: mockFn().mockResolvedValue([{ id: 'thread-a', notes: [{ id: 12, body: 'review test-secret',
      type: 'DiffNote', author: user, system: false, resolvable: true, resolved: false, position: { new_path: 'tracked', new_line: 7 } }] }]),
    listPipelines: mockFn().mockResolvedValue([mr.head_pipeline]), getPipelineJobs: mockFn().mockResolvedValue([{ id: 33, name: 'lint', status: 'failed' }]),
    getRepositoryFile: mockFn().mockResolvedValue(null), createIssue: mockFn().mockResolvedValue({ iid: 12, title: 'Branch failure' }),
    createCommitComment: mockFn(), createIssueNote: vi.fn(create), updateIssueNote: mockFn(), getIssue: mockFn(),
    syncIssueStatusLabel: mockFn(), createMergeRequestNote: vi.fn(create), updateMergeRequestNote: mockFn(),
    createMergeRequestDiscussionNote: vi.fn(create), updateMergeRequestDiscussionNote: mockFn() };
  const run = vi.fn<(turn: TurnInput) => Promise<string>>().mockResolvedValue('fixed');
  const runIssue = vi.fn<(turn: TurnInput) => Promise<string>>().mockResolvedValue('branch plan');
  const watchEngine: WatchEngine = new WatchEngine({ config, repo, gitlab,
    wakeQueuedIssue: session => issueWorker.wakeQueuedIssue(session),
    wakeMrSession: (session, reason) => worker.wakeSession(session, reason) });
  const issueWorker: SessionOrchestrator = new SessionOrchestrator(config, repo, gitlab, { run: runIssue }, {}, watchEngine, undefined,
    (mr, speaker) => worker.handleMrCreated(mr, speaker));
  const decide = mockFn().mockResolvedValue({ action: { type: 'choice', choice: 'run' },
    risk_class: { type: 'choice', choice: 'safe_reversible' }, safe_to_auto_approve: { type: 'noul', noul: 1 }, impact: { type: 'score', score: 1 } });
  const onEvent = mockFn();
  const worker = new MergeRequestOrchestrator(config, repo, gitlab, { run }, { decision: { provider: 'custom', threshold: 0.9, decide }, gateway: new InteractionGateway(config, repo, { onEvent }, { gitlab }),
    watchEngine,
    runHubEvent: (event, body, label, options) => runHubEvent(gitlab, config, event, body, issueWorker, label, options) });
  const report = vi.fn();
  const queue = new WebhookQueue((event, id) => dispatchWebhook(issueWorker, event, id, worker), report);
  const app = createWebhookApp(config, gitlab, (id, event) => queue.submit(id, event), undefined, undefined, watchEngine);
  const post = (payload: object, id = randomUUID()) => app.inject({ method: 'POST', url: '/webhooks/gitlab', payload,
    headers: { 'x-gitlab-token': 'hook', 'idempotency-key': id } });
  const drain = async () => { await queue.drain(); await worker.drain(); };
  const send = async (payload: object) => { const res = await post(payload); await drain(); return res; };
  onTestFinished(async () => {
    queue.stop(); await drain(); await app.close(); await rm(root, { recursive: true, force: true });
    expect(report).not.toHaveBeenCalled();
  });
  const session = async () => (await repo.getSessionByMr(mr.target_project_id, mr.iid))!;
  async function link() {
    const hub = await repo.getOrCreateSession(1, 21, 'Linked issue');
    await repo.upsertMergeRequest({ sessionId: hub.id, worktreeId: null, targetProjectId: 2, targetProjectPath: 'org/app',
      mrIid: 1, mrTitle: mr.title, mrState: 'opened', mrWebUrl: mr.web_url, sourceBranch: 'feature', targetBranch: 'main',
      latestPipelineId: null, latestPipelineStatus: null });
    return hub;
  }
  return { root, config, repo, mr, gitlab, run, runIssue, issueWorker, worker, decide, onEvent, post, drain, send, session, link };
}
